//! Control-plane metadata store contract ([`MetadataStore`]), governance validation helpers,
//! DuckDB SQL view rendering, and configuration credential-leak guards.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as B64, STANDARD_NO_PAD as B64_NO_PAD};
use jiff::{SignedDuration, Timestamp};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use unbak_core::SecretBytes;
use unbak_policy::{
    MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST, MAX_REDACT_KEEP_LAST, RegexMaskValidationError,
    SemiStructuredFormat, SemiStructuredLeafAction, SemiStructuredValidationError,
    compile_and_inspect_regex_pattern, validate_csv_default_rule_action, validate_csv_index_entry,
    validate_csv_index_rules_bounds, validate_csv_mask_config,
    validate_lower_env_no_match_fallback, validate_lower_env_parse_error_fallback,
    validate_lower_env_regex_sub_rule, validate_lower_env_semi_structured_sub_rule,
    validate_regex_group_leaf_action, validate_regex_rules_bounds,
    validate_semi_structured_path_entry, validate_semi_structured_path_rules_bounds,
};
use uuid::Uuid;

use crate::audit::AuditEvent;
use crate::auth::{
    Argon2Limiter, AuthUser, AuthenticatedToken, ZeroizingSecret,
    is_oauth_application_allowed_permission,
};
use crate::error::{Result, ServerError};
use crate::events::{
    NotificationSubscriptionFilter, NotificationSubscriptionMask, RealtimeEventKind,
    RealtimeEventRouteContext,
};
use crate::models::{
    AbortRunRequest, ActiveSessionSummary, AddGroupMemberRequest, AffectedPolicyRef,
    ApiTokenSummary, ApplySchemaChangesToDraftRequest, ApplySchemaChangesToDraftResponse,
    ApprovalDecisionRequest, ApprovalQueueEntry, AuditEntry, AuditListResponse,
    AuditVerifyResponse, BulkPipelineScheduleRequest, BulkPipelineScheduleResponse,
    CatalogColumnDto, CatalogResponse, CatalogTableDto, ClassificationLabel,
    ClassificationListResponse, ClassificationRecord, ClassificationRulePackRecord,
    ClearPipelineRequest, ClonePipelineRequest, ClonePolicyRequest, ColumnAction, CommitRunRequest,
    CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse, CompletePartitionRequest,
    CompleteProbeJobRequest, ComplianceReport, ConfirmPasswordResetResponse, Connection,
    ConnectionOverview, CreateApiTokenRequest, CreateApiTokenResponse,
    CreateClassificationRulePackRequest, CreateConnectionRequest, CreateGroupRequest,
    CreateNotificationChannelRequest, CreateOAuthApplicationRequest,
    CreateOAuthApplicationResponse, CreatePipelineRequest, CreatePipelineTagRequest,
    CreatePolicyRequest, CreatePolicyVersionRequest, CreateRoleRequest, CreateScimTokenRequest,
    CreateScimTokenResponse, CreateSecretRequest, CreateSinkRequest, CreateTransformPresetRequest,
    CreateUserInvitationRequest, CreateWorkspaceRequest,
    DEFAULT_OAUTH_APPLICATION_TOKEN_TTL_MINUTES, DeleteClassificationRulePackResponse,
    DeleteConnectionResponse, DeleteGroupResponse, DeleteNotificationChannelResponse,
    DeletePipelineResponse, DeletePipelineTagResponse, DeleteRoleResponse,
    DeleteSampleDatasetResponse, DeleteSecretResponse, DeleteSinkResponse,
    DeleteTransformPresetResponse, DeleteUserResponse, DiscoveryJob, DocEntry, DryRunResponse,
    FailDiscoveryJobRequest, FailPartitionOutcome, FailPartitionRequest, FailProbeJobRequest,
    FakeKind, GeneralizeMode, GovernanceReadiness, HeartbeatDiscoveryJobRequest, HeartbeatRequest,
    ImportPipelineRequest, ImportTransformPresetsRequest, ImportTransformPresetsResponse,
    InvitationDeliveryStatus, LeaseDiscoveryJobRequest, LeasePartitionRequest,
    LeaseProbeJobRequest, LeaseWorkRequest, LeasedDiscoveryJob, LeasedProbeJob, LeasedWork,
    LineageEdge, LoginResponse, LogoutOtherSessionsResponse, LogoutResponse,
    MAX_OAUTH_APPLICATION_TOKEN_TTL_MINUTES, MAX_OAUTH_SECRET_OVERLAP_MINUTES,
    MIN_OAUTH_APPLICATION_TOKEN_TTL_MINUTES, NotificationChannel, NotificationChannelKind,
    NotificationDelivery, OAuthApplicationSummary, OAuthTokenResponse, OidcUserUpsert, Permission,
    PermissionOverride, Pipeline, PipelineExport, PipelineHealthStatus, PipelineScheduleStatus,
    PipelineSyncSummaryResponse, PipelineTag, PipelineTimelineCategory, PipelineTimelineResponse,
    Policy, PolicyDecisionResponse, PolicyDefinition, PolicyEnvironment, PolicyExport,
    PolicyVersion, PolicyVersionState, PolicyVersionSummary, PqcChallengeResponse,
    PqcEncryptedEnvelope, PqcPublicKeysResponse, PreviewSchemaChangesForDraftRequest,
    PreviewSchemaChangesForDraftResponse, ProbeJob, ProbeJobTargetKind, ProbeJobTargetSpec,
    ProbeStepResult, PropagateTransformPresetRequest, PropagateTransformPresetResponse,
    PushPartitionLogsRequest, PushPartitionLogsResponse, RecordPostJobResultRequest,
    RemoveWorkspaceBindingResponse, ReportProbeProgressRequest, ResetTableWatermarkResponse,
    ResolveSchemaChangeRequest, RetryFailedPartitionsRequest, ReviewClassificationRequest,
    RevokeApiTokenResponse, RevokeOAuthApplicationResponse, RevokeSessionResponse,
    RevokeSessionsResponse, Role, RoleRecord, RotateOAuthApplicationSecretRequest,
    RotateOAuthApplicationSecretResponse, RotatePqcKeysRequest, RotateSecretRequest, RulePack, Run,
    RunListResponse, RunLogEntry, RunLogLevel, RunLogMode, RunLogsResponse, RunPartition,
    RunPrivacyReport, RunStatus, RuntimeEnvironmentSettingOverride, ScheduledTickOutcome,
    SchemaChange, SchemaChangeKind, SchemaChangeSeverity, SchemaChangeStatus, SchemaChangesSummary,
    ScimActivityEntry, ScimFilterClause, ScimGroupMutationResult, ScimGroupPatchInput,
    ScimGroupRecord, ScimGroupSummary, ScimGroupWriteInput, ScimListPage, ScimTokenAuth,
    ScimTokenSummary, ScimUserCreateInput, ScimUserMutationResult, ScimUserPatchInput,
    ScimUserRecord, SecretRef, SeedSampleDatasetResponse, SetGroupRolesRequest,
    SetTableWatermarkRequest, SetWorkspaceGroupRolesRequest, SetWorkspaceMemberRolesRequest,
    SinkPolicyTablesEntry, SinkRecord, SourceSnapshot, StartPostJobRequest, StartRunRequest,
    SuggestionStatus, TableWatermark, TableWatermarkListResponse, TimeoutWatchdogOutcome,
    TransformParams, TransformPresetExportBundle, TransformPresetRecord, TransformPresetUsage,
    UnmaskSampleRequest, UnmaskSampleResponse, UpdateClassificationRulePackRequest,
    UpdateConnectionRequest, UpdateGroupRequest, UpdateNotificationChannelRequest,
    UpdateOAuthApplicationRequest, UpdatePipelineRequest, UpdatePipelineScheduleRequest,
    UpdatePipelineTagRequest, UpdatePolicyRequest, UpdateRoleRequest,
    UpdateScimGroupMappingRequest, UpdateSecretRequest, UpdateSinkRequest,
    UpdateTransformPresetRequest, UpdateUserRequest, UpdateWorkspaceRequest,
    UpdateWorkspaceSignupSettingsRequest, UpdateWorkspaceSmtpSettingsRequest, UpsertDocRequest,
    UsageExportResult, UsageSummaryResponse, UserGroupRecord, UserInvitation, UserProfile,
    ValidateInvitationResponse, ValidatePasswordResetResponse, WebhookCustomHeader,
    WebhookPayloadProperty, WorkerActivityKind, WorkerFleetSummary, WorkerFleetTransition,
    WorkerMemoryTelemetry, WorkerStatus, Workspace, WorkspaceDetail,
    WorkspacePipelineHealthSummaryResponse, WorkspaceSignupSettings, WorkspaceSmtpSettings,
    WorkspaceSummary,
};
use crate::notifications::ResolvedEventScope;

/// Maximum length for validated SQL schema/table identifiers in generated DuckDB views.
const MAX_SQL_IDENT_LEN: usize = 128;

/// Maximum number of tracked worker entries retained in the bounded in-memory worker registry.
pub const MAX_TRACKED_WORKERS: usize = 512;

/// Maximum age in seconds since a worker's last poll/heartbeat to be considered `online`.
pub const WORKER_ONLINE_THRESHOLD_SECS: i64 = 15;

/// Maximum age in seconds since a worker's last poll/heartbeat to be considered `stale`
/// before transitioning to `offline`.
pub const WORKER_STALE_THRESHOLD_SECS: i64 = 60;

/// Retention TTL in seconds (`24 hours`) before an `offline` worker is evicted from memory.
pub const WORKER_EVICTION_TTL_SECS: i64 = 24 * 60 * 60;

/// Allowed object-store URI schemes for Iceberg warehouse URLs in generated DuckDB views.
const ALLOWED_WAREHOUSE_SCHEMES: &[&str] = &[
    "s3://", "s3a://", "az://", "abfs://", "abfss://", "gs://", "gcs://", "file://", "https://",
    "http://",
];

/// Credential-like JSON key substrings forbidden in `Connection.config` and `SinkRecord.config`
/// (ADR 0008 requires referencing credentials via `secret_id` instead).
const FORBIDDEN_CONFIG_CREDENTIAL_TOKENS: &[&str] = &[
    "password",
    "passwd",
    "passphrase",
    "secret",
    "token",
    "private_key",
    "ssh_key",
    "sas_token",
    "access_key",
    "api_key",
    "connection_string",
];

/// Explicit allow-list of primary credential secret `purpose` tags permitted for source
/// connections, target sinks, and worker probe primary credential unwrapping (ADR 0008).
///
/// Dedicated-role purposes (`"ssh_tunnel_credential"` for `ssh_tunnel_secret_id`,
/// `"tls_client_cert"` for PostgreSQL `config.tls_client_secret_id`) and non-credential purposes
/// (such as `"tokenization"`, `"date_shift"`, `"fake_seed"`, `"webhook_signing"`,
/// `"audit_signing"`, `"token_signing"`, and `"credential_kem"`) are strictly rejected here so
/// callers cannot attach mTLS/SSH private keys or de-identification/signing keys as primary
/// `secret_id` credentials.
pub const ALLOWED_CREDENTIAL_SECRET_PURPOSES: &[&str] = &[
    "connection_credential",
    "sink_credential",
    "backup_cert",
    "connection_auth",
];

/// Returns `true` if `purpose` is in [`ALLOWED_CREDENTIAL_SECRET_PURPOSES`].
#[must_use]
pub fn is_allowed_credential_secret_purpose(purpose: &str) -> bool {
    let trimmed = purpose.trim();
    ALLOWED_CREDENTIAL_SECRET_PURPOSES.contains(&trimmed)
}

/// Explicit allow-list of secret `purpose` tags permitted for SSH bastion tunnel credentials
/// (`ssh_tunnel_secret_id`, ADR 0008).
pub const ALLOWED_SSH_TUNNEL_SECRET_PURPOSES: &[&str] = &["ssh_tunnel_credential"];

/// Returns `true` if `purpose` is in [`ALLOWED_SSH_TUNNEL_SECRET_PURPOSES`].
#[must_use]
pub fn is_allowed_ssh_tunnel_secret_purpose(purpose: &str) -> bool {
    let trimmed = purpose.trim();
    ALLOWED_SSH_TUNNEL_SECRET_PURPOSES.contains(&trimmed)
}

/// Explicit allow-list of secret `purpose` tags permitted for PostgreSQL mTLS client
/// certificates and private keys (`config.tls_client_secret_id`, ADR 0008).
pub const ALLOWED_TLS_CLIENT_SECRET_PURPOSES: &[&str] = &["tls_client_cert"];

/// Returns `true` if `purpose` is in [`ALLOWED_TLS_CLIENT_SECRET_PURPOSES`].
#[must_use]
pub fn is_allowed_tls_client_secret_purpose(purpose: &str) -> bool {
    let trimmed = purpose.trim();
    ALLOWED_TLS_CLIENT_SECRET_PURPOSES.contains(&trimmed)
}

/// Returns `true` if `purpose` is selectable in connector secret pickers
/// (`GET /api/connections/credential-keys`), covering primary credentials, SSH tunnel keys,
/// and PostgreSQL mTLS client certificates without widening primary `secret_id` validation
/// (ADR 0008).
#[must_use]
pub fn is_selectable_connector_secret_purpose(purpose: &str) -> bool {
    is_allowed_credential_secret_purpose(purpose)
        || is_allowed_ssh_tunnel_secret_purpose(purpose)
        || is_allowed_tls_client_secret_purpose(purpose)
}

/// Explicit allow-list of secret `purpose` tags permitted for outbound notification webhook
/// HMAC-SHA256 signing (ADR 0008).
///
/// Non-webhook purposes (such as `"connection_credential"`, `"sink_credential"`, `"backup_cert"`,
/// `"tokenization"`, `"date_shift"`, `"fake_seed"`, `"audit_signing"`, `"token_signing"`, and
/// `"credential_kem"`) are strictly rejected so callers cannot bind credential or de-identification
/// keys to outbound webhook channels.
pub const ALLOWED_WEBHOOK_SECRET_PURPOSES: &[&str] = &["webhook_signing"];

/// Returns `true` if `purpose` is in [`ALLOWED_WEBHOOK_SECRET_PURPOSES`].
#[must_use]
pub fn is_allowed_webhook_secret_purpose(purpose: &str) -> bool {
    let trimmed = purpose.trim();
    ALLOWED_WEBHOOK_SECRET_PURPOSES.contains(&trimmed)
}

/// Explicit allow-list of secret `purpose` tags permitted for workspace SMTP relay authentication
/// credentials (ADR 0008).
///
/// Non-SMTP purposes (such as `"connection_credential"`, `"sink_credential"`, `"backup_cert"`,
/// `"webhook_signing"`, `"tokenization"`, `"date_shift"`, `"fake_seed"`, `"audit_signing"`,
/// `"token_signing"`, and `"credential_kem"`) are strictly rejected so callers cannot bind
/// connector, webhook, or de-identification keys to the outbound SMTP relay.
pub const ALLOWED_SMTP_SECRET_PURPOSES: &[&str] = &["smtp_credential"];

/// Returns `true` if `purpose` is in [`ALLOWED_SMTP_SECRET_PURPOSES`].
#[must_use]
pub fn is_allowed_smtp_secret_purpose(purpose: &str) -> bool {
    let trimmed = purpose.trim();
    ALLOWED_SMTP_SECRET_PURPOSES.contains(&trimmed)
}

/// Returns the explicit allow-list of primary credential secret `purpose` tags permitted for a
/// given connector target kind and connector engine kind (ADR 0008).
///
/// - `mssql-bak` source connections accept `connection_credential`, `backup_cert`, and
///   `connection_auth`.
/// - `postgres` and other source connections accept `connection_credential` and
///   `connection_auth` (`tls_client_cert` is restricted to `config.tls_client_secret_id` and
///   `ssh_tunnel_credential` is restricted to `ssh_tunnel_secret_id`).
/// - Target sinks (`clickhouse`, `iceberg`) accept `connection_credential`, `sink_credential`,
///   and `connection_auth` (`ssh_tunnel_credential` is restricted to `ssh_tunnel_secret_id`).
#[must_use]
pub fn allowed_credential_secret_purposes_for_target(
    target_kind: ProbeJobTargetKind,
    connector_kind: &str,
) -> &'static [&'static str] {
    match target_kind {
        ProbeJobTargetKind::Connection => {
            if connector_kind.trim().eq_ignore_ascii_case("mssql-bak") {
                &["connection_credential", "backup_cert", "connection_auth"]
            } else {
                &["connection_credential", "connection_auth"]
            }
        }
        ProbeJobTargetKind::Sink => &[
            "connection_credential",
            "sink_credential",
            "connection_auth",
        ],
    }
}

/// Returns `true` if `purpose` is allowed for the specified connector target and engine kind.
#[must_use]
pub fn is_allowed_credential_secret_purpose_for_target(
    target_kind: ProbeJobTargetKind,
    connector_kind: &str,
    purpose: &str,
) -> bool {
    let trimmed = purpose.trim();
    allowed_credential_secret_purposes_for_target(target_kind, connector_kind).contains(&trimmed)
}

/// Secret `purpose` tags whose key material is generated or managed server-side and must not
/// accept user-uploaded credential payloads on `PATCH /api/keys/{id}` (ADR 0008).
pub const SERVER_GENERATED_SECRET_PURPOSES: &[&str] = &[
    "tokenization",
    "date_shift",
    "fake_seed",
    "audit_signing",
    "token_signing",
    "credential_kem",
];

/// Returns `true` if `purpose` is a server-generated or internal PQC key purpose that must reject
/// user-uploaded secret payloads.
#[must_use]
pub fn is_server_generated_secret_purpose(purpose: &str) -> bool {
    let trimmed = purpose.trim();
    SERVER_GENERATED_SECRET_PURPOSES.contains(&trimmed)
}

/// Authentication method for an optional per-connector SSH bastion tunnel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SshTunnelMethod {
    /// Authenticate to the bastion using an envelope-encrypted SSH private key (PEM / OpenSSH).
    SshKey,
    /// Authenticate to the bastion using an envelope-encrypted SSH password.
    Password,
}

impl SshTunnelMethod {
    /// Canonical config string identifier (`"ssh_key"` or `"password"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SshKey => "ssh_key",
            Self::Password => "password",
        }
    }
}

/// Validated non-secret SSH bastion tunnel configuration parsed from a connector `config` JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSshTunnelConfig {
    /// Bastion authentication method (`ssh_key` or `password`).
    pub method: SshTunnelMethod,
    /// Bastion hostname or IP address.
    pub host: String,
    /// Bastion SSH TCP port (1..=65535, default 22).
    pub port: u16,
    /// Bastion SSH username.
    pub user: String,
    /// Canonical pinned OpenSSH SHA-256 host key fingerprint (`SHA256:<unpadded-base64>`).
    pub host_key_fingerprint: String,
    /// Raw 32-byte SHA-256 digest of the pinned bastion host public key.
    pub host_key_fingerprint_bytes: [u8; 32],
}

/// Returns `true` if the connector target kind and engine support built-in SSH tunneling.
#[must_use]
pub fn connector_supports_ssh_tunnel(
    target_kind: ProbeJobTargetKind,
    connector_kind: &str,
) -> bool {
    matches!(
        (
            target_kind,
            connector_kind.trim().to_ascii_lowercase().as_str()
        ),
        (ProbeJobTargetKind::Connection, "postgres") | (ProbeJobTargetKind::Sink, "clickhouse")
    )
}

/// Parse and validate an OpenSSH SHA-256 host key fingerprint (`SHA256:<base64>`).
///
/// Accepts optional trailing `=` padding and normalizes to canonical unpadded `SHA256:<base64>`
/// alongside the decoded 32-byte SHA-256 digest.
pub fn parse_ssh_host_key_fingerprint(
    raw: &str,
) -> std::result::Result<(String, [u8; 32]), String> {
    let trimmed = raw.trim();
    let Some((prefix, b64_part)) = trimmed.split_once(':') else {
        return Err(
            "SSH `ssh_tunnel_host_key_fingerprint` must start with `SHA256:` followed by a base64 SHA-256 digest"
                .to_owned(),
        );
    };
    if !prefix.eq_ignore_ascii_case("sha256") || b64_part.is_empty() {
        return Err(
            "SSH `ssh_tunnel_host_key_fingerprint` must use `SHA256:<base64>` format".to_owned(),
        );
    }
    let decoded = B64_NO_PAD
        .decode(b64_part)
        .or_else(|_| B64.decode(b64_part))
        .map_err(|_| {
            "SSH `ssh_tunnel_host_key_fingerprint` contains invalid base64 after `SHA256:`"
                .to_owned()
        })?;
    let bytes: [u8; 32] = decoded.try_into().map_err(|_| {
        "SSH `ssh_tunnel_host_key_fingerprint` must decode to a 32-byte SHA-256 digest".to_owned()
    })?;
    Ok((format!("SHA256:{}", B64_NO_PAD.encode(bytes)), bytes))
}

fn parse_ssh_tunnel_port(config: &serde_json::Value) -> std::result::Result<u16, String> {
    match config.get("ssh_tunnel_port") {
        None | Some(serde_json::Value::Null) => Ok(22),
        Some(serde_json::Value::Number(n)) => n
            .as_u64()
            .and_then(|v| u16::try_from(v).ok())
            .filter(|&p| p >= 1)
            .ok_or_else(|| {
                "SSH `ssh_tunnel_port` must be an integer between 1 and 65535".to_owned()
            }),
        Some(serde_json::Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                Ok(22)
            } else {
                trimmed
                    .parse::<u16>()
                    .ok()
                    .filter(|&p| p >= 1)
                    .ok_or_else(|| {
                        "SSH `ssh_tunnel_port` must be an integer between 1 and 65535".to_owned()
                    })
            }
        }
        Some(_) => Err("SSH `ssh_tunnel_port` must be an integer between 1 and 65535".to_owned()),
    }
}

/// Parse and validate optional SSH tunnel settings from a connector `config` JSON object.
///
/// Returns `Ok(None)` when `ssh_tunnel_method` is absent, null, empty, or `"none"`.
/// Returns `Ok(Some(ParsedSshTunnelConfig))` when `ssh_tunnel_method` is `"ssh_key"` or
/// `"password"` and all required bastion fields (`ssh_tunnel_host`, `ssh_tunnel_port`,
/// `ssh_tunnel_user`, `ssh_tunnel_host_key_fingerprint`) are valid.
pub fn parse_ssh_tunnel_config(
    config: &serde_json::Value,
) -> std::result::Result<Option<ParsedSshTunnelConfig>, String> {
    let Some(obj) = config.as_object() else {
        return Ok(None);
    };
    let raw_method = match obj.get("ssh_tunnel_method") {
        None | Some(serde_json::Value::Null) => return Ok(None),
        Some(serde_json::Value::String(s)) => s.trim().to_ascii_lowercase(),
        Some(_) => {
            return Err(
                "SSH `ssh_tunnel_method` must be one of `none`, `ssh_key`, or `password`"
                    .to_owned(),
            );
        }
    };
    let method = match raw_method.as_str() {
        "" | "none" => return Ok(None),
        "ssh_key" => SshTunnelMethod::SshKey,
        "password" => SshTunnelMethod::Password,
        _ => {
            return Err(
                "SSH `ssh_tunnel_method` must be one of `none`, `ssh_key`, or `password`"
                    .to_owned(),
            );
        }
    };
    let host = config_trimmed_str(config, "ssh_tunnel_host").unwrap_or("");
    if host.is_empty() || host.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(
            "SSH tunnel requires a non-empty `ssh_tunnel_host` without whitespace or control characters"
                .to_owned(),
        );
    }
    let port = parse_ssh_tunnel_port(config)?;
    let user = config_trimmed_str(config, "ssh_tunnel_user").unwrap_or("");
    if user.is_empty() || user.chars().any(char::is_control) {
        return Err(
            "SSH tunnel requires a non-empty `ssh_tunnel_user` without control characters"
                .to_owned(),
        );
    }
    let raw_fp = config_trimmed_str(config, "ssh_tunnel_host_key_fingerprint").unwrap_or("");
    if raw_fp.is_empty() {
        return Err(
            "SSH tunnel requires a pinned `ssh_tunnel_host_key_fingerprint` (`SHA256:<base64>`)"
                .to_owned(),
        );
    }
    let (host_key_fingerprint, host_key_fingerprint_bytes) =
        parse_ssh_host_key_fingerprint(raw_fp)?;
    Ok(Some(ParsedSshTunnelConfig {
        method,
        host: host.to_owned(),
        port,
        user: user.to_owned(),
        host_key_fingerprint,
        host_key_fingerprint_bytes,
    }))
}

/// Canonical endpoint identity binding a credential secret to an authorized connector target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretTargetBinding {
    /// Whether the target is a source connection or a target sink.
    pub target_kind: ProbeJobTargetKind,
    /// Canonical lowercase connector kind (for example `"postgres"`, `"mssql-bak"`,
    /// `"clickhouse"`, `"iceberg"`).
    pub connector_kind: String,
    /// Primary normalized endpoint origin (`scheme://host:port`), PostgreSQL target
    /// (`host:port|sslmode=<mode>`), or storage authority (including cloud account/region
    /// qualifiers when they govern the worker's outbound destination).
    pub primary_target: String,
    /// Optional secondary endpoint origin (for example `mssql-bak` `endpoint`/`endpoint_url` or
    /// Iceberg `catalog_url`/`catalog_uri`).
    pub secondary_target: Option<String>,
    /// Optional custom object-store endpoint origin (`endpoint`/`endpoint_url`) for storage-backed
    /// targets such as `mssql-bak` and `iceberg`.
    pub storage_endpoint: Option<String>,
    /// Optional canonical SSH bastion binding (`bastion_host:bastion_port|fp=SHA256:...`) when
    /// SSH tunneling is enabled on the connector.
    pub ssh_tunnel: Option<String>,
}

fn normalize_binding_host(host: &str) -> String {
    host.trim()
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn format_host_port(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn normalize_http_target_origin(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if scheme_lower != "http" && scheme_lower != "https" {
        return None;
    }
    let canonical_url = format!("{scheme_lower}://{rest}");
    let (host, port) = crate::probes::parse_http_host_port(&canonical_url)?;
    let normalized = normalize_binding_host(&host);
    if normalized.is_empty() {
        return None;
    }
    Some(format!(
        "{scheme_lower}://{}",
        format_host_port(&normalized, port)
    ))
}

/// Returns `true` if `bucket` is a valid object-store bucket or container segment.
///
/// Accepts only non-empty ASCII alphanumeric characters, `.`, `-`, and `_`, with no leading or
/// trailing `.` or `-` and no `..` sequence. This rejects query/fragment delimiters (`?`, `#`),
/// percent-encoded delimiters (`%3F`, `%23`), embedded credentials (`@`), port separators (`:`),
/// path separators (`/` and `\`), whitespace, and control characters.
#[must_use]
pub fn is_valid_object_store_bucket(bucket: &str) -> bool {
    !bucket.is_empty()
        && !bucket.starts_with('.')
        && !bucket.ends_with('.')
        && !bucket.starts_with('-')
        && !bucket.ends_with('-')
        && !bucket.contains("..")
        && bucket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// Returns `true` if `scheme` is an Azure object-store URI scheme (`az`, `abfs`, `abfss`).
#[must_use]
pub fn is_azure_object_store_scheme(scheme: &str) -> bool {
    scheme.eq_ignore_ascii_case("az")
        || scheme.eq_ignore_ascii_case("abfs")
        || scheme.eq_ignore_ascii_case("abfss")
}

/// Returns `true` if `account` is a valid Azure Storage account name:
/// 3 to 24 lowercase ASCII alphanumeric characters (`^[a-z0-9]{3,24}$`).
#[must_use]
pub fn is_valid_azure_account_name(account: &str) -> bool {
    (3..=24).contains(&account.len())
        && account
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// Parsed components of an Azure object-store URI (`az://`, `abfs://`, or `abfss://`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAzureUri<'a> {
    /// Canonical lowercase scheme (`"az"`, `"abfs"`, or `"abfss"`).
    pub scheme: &'static str,
    /// Container (filesystem) name.
    pub container: &'a str,
    /// Optional storage account name parsed from an `@<account>.(dfs|blob).core.windows.net`
    /// host authority (only valid on `abfs://` and `abfss://`).
    pub uri_account: Option<String>,
    /// Object path prefix after the authority (leading `/` trimmed).
    pub prefix: &'a str,
}

/// Parse an Azure object-store URI (`az://`, `abfs://`, or `abfss://`).
///
/// Returns:
/// - `Ok(None)` if `uri` does not use an Azure scheme;
/// - `Ok(Some(ParsedAzureUri))` if `uri` is a valid short (`az://<container>/<prefix>`,
///   `abfs(s)://<container>/<prefix>`) or `@`-authority Azure URI
///   (`abfs(s)://<container>@<account>.dfs.core.windows.net[:443]/<prefix>` or
///   `abfs(s)://<container>@<account>.blob.core.windows.net[:443]/<prefix>`);
/// - `Err(msg)` if the Azure URI is malformed, contains embedded credentials, or has an invalid
///   container or storage account host.
///
/// # Errors
/// Returns an error string when an Azure-schemed URI is malformed or violates ADR 0008.
pub fn parse_azure_uri(uri: &str) -> std::result::Result<Option<ParsedAzureUri<'_>>, String> {
    let trimmed = uri.trim();
    let Some((raw_scheme, rest)) = trimmed.split_once("://") else {
        return Ok(None);
    };
    let scheme: &'static str = if raw_scheme.eq_ignore_ascii_case("az") {
        "az"
    } else if raw_scheme.eq_ignore_ascii_case("abfs") {
        "abfs"
    } else if raw_scheme.eq_ignore_ascii_case("abfss") {
        "abfss"
    } else {
        return Ok(None);
    };

    if rest.contains('?') || rest.contains('#') {
        return Err(
            "Azure object-store URI must not contain query parameters or fragments; store credentials in `secrets` and reference via `secret_id` (ADR 0008)."
                .to_owned(),
        );
    }
    if rest.contains('\\') || rest.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(
            "Azure object-store URI must not contain backslashes, whitespace, or control characters."
                .to_owned(),
        );
    }

    let (authority, prefix) = match rest.split_once('/') {
        Some((a, p)) => (a, p.trim_start_matches('/')),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err("Azure object-store URI is missing a container name.".to_owned());
    }
    if authority_has_embedded_credentials(scheme, authority) {
        return Err(
            "Azure object-store URI must not contain embedded URL credentials; store credentials in `secrets` and reference via `secret_id` (ADR 0008)."
                .to_owned(),
        );
    }

    if let Some((container, host_part)) = authority.split_once('@') {
        if !is_valid_object_store_bucket(container) {
            return Err("Azure object-store URI contains an invalid container name.".to_owned());
        }
        let host_lower = host_part.to_ascii_lowercase();
        let host_no_port = host_lower.strip_suffix(":443").unwrap_or(&host_lower);
        let account = host_no_port
            .strip_suffix(".dfs.core.windows.net")
            .or_else(|| host_no_port.strip_suffix(".blob.core.windows.net"))
            .ok_or_else(|| {
                "Azure `@`-authority host must end with `.dfs.core.windows.net` or `.blob.core.windows.net`."
                    .to_owned()
            })?;
        if !is_valid_azure_account_name(account) {
            return Err(
                "Invalid Azure storage account name in URI authority; expected 3-24 lowercase ASCII alphanumeric characters."
                    .to_owned(),
            );
        }
        Ok(Some(ParsedAzureUri {
            scheme,
            container,
            uri_account: Some(account.to_owned()),
            prefix,
        }))
    } else {
        if !is_valid_object_store_bucket(authority) {
            return Err("Azure object-store URI contains an invalid container name.".to_owned());
        }
        Ok(Some(ParsedAzureUri {
            scheme,
            container: authority,
            uri_account: None,
            prefix,
        }))
    }
}

/// Resolve the effective Azure storage account name from an optional URI authority account and an
/// optional `config.account_name` field.
///
/// Enforces fail-closed validation:
/// - Rejects conflicting account names when both URI authority and `account_name` are provided.
/// - When `has_custom_endpoint` is `false`, requires a resolved account name and validates it
///   against [`is_valid_azure_account_name`].
/// - When `has_custom_endpoint` is `true` (e.g. Azurite), `account_name` is optional.
///
/// # Errors
/// Returns an actionable error string when account resolution fails or values conflict.
pub fn resolve_azure_account_name(
    uri_account: Option<&str>,
    config_account: Option<&str>,
    has_custom_endpoint: bool,
) -> std::result::Result<Option<String>, String> {
    let uri_acct = uri_account.map(str::trim).filter(|s| !s.is_empty());
    let cfg_acct = config_account.map(str::trim).filter(|s| !s.is_empty());

    match (uri_acct, cfg_acct) {
        (Some(u), Some(c)) => {
            if !has_custom_endpoint && !is_valid_azure_account_name(c) {
                return Err(
                    "Invalid Azure storage account name; provide a valid 3-24 character lowercase alphanumeric `account_name`."
                        .to_owned(),
                );
            }
            if !u.eq_ignore_ascii_case(c) {
                return Err(
                    "Azure storage account mismatch: URI authority account does not match configured `account_name`."
                        .to_owned(),
                );
            }
            Ok(Some(u.to_ascii_lowercase()))
        }
        (Some(u), None) => {
            if !has_custom_endpoint && !is_valid_azure_account_name(u) {
                return Err(
                    "Invalid Azure storage account name in URI authority; expected 3-24 lowercase ASCII alphanumeric characters."
                        .to_owned(),
                );
            }
            Ok(Some(u.to_ascii_lowercase()))
        }
        (None, Some(c)) => {
            if !has_custom_endpoint && !is_valid_azure_account_name(c) {
                return Err(
                    "Invalid Azure storage account name; provide a valid 3-24 character lowercase alphanumeric `account_name`."
                        .to_owned(),
                );
            }
            Ok(Some(c.to_ascii_lowercase()))
        }
        (None, None) => {
            if has_custom_endpoint {
                Ok(None)
            } else {
                Err(
                    "Azure storage URI requires `account_name` (or an `@<account>.dfs.core.windows.net` / `@<account>.blob.core.windows.net` authority) unless a custom `endpoint_url` is configured."
                        .to_owned(),
                )
            }
        }
    }
}

/// Maximum permitted byte length for a dead-letter object-store URI prefix or artifact URI.
pub const MAX_DEAD_LETTER_URI_LEN: usize = 512;

/// Maximum permitted number of distinct rejection reason keys recorded per partition or run.
pub const MAX_REJECTION_REASON_CATEGORIES: usize = 64;

/// Maximum permitted number of dead-letter artifact entries recorded per partition.
pub const MAX_DEAD_LETTER_ARTIFACTS_PER_PARTITION: usize = 32;

/// Validate and normalize an optional pipeline [`crate::models::DeadLetterPolicy`].
///
/// Enforces fail-closed validation:
/// - `quarantine_continue` requires a valid object-store URI prefix (`s3://`, `gs://`, `az://`,
///   `abfs://`, `abfss://`, or `file:///`) with no embedded credentials, query/fragment delimiters,
///   or path traversal (`..`), and defaults `max_rejected_rows_per_partition` to `500`.
/// - `max_rejected_rows_per_partition`, when present, must be within
///   `1..=MAX_REJECTED_ROWS_PER_PARTITION_LIMIT`.
/// - `encryption_key_id`, when present, must be non-empty, `<= 128` ASCII identifier characters;
///   `encryption_key_version` must be `>= 1` and requires `encryption_key_id`.
///
/// # Errors
/// Returns [`crate::error::ServerError::Validation`] if any field is invalid.
pub fn validate_dead_letter_policy(
    policy: Option<crate::models::DeadLetterPolicy>,
) -> crate::error::Result<Option<crate::models::DeadLetterPolicy>> {
    use crate::models::{
        DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION, DeadLetterMode, DeadLetterPolicy,
        MAX_REJECTED_ROWS_PER_PARTITION_LIMIT,
    };

    let Some(mut policy) = policy else {
        return Ok(None);
    };

    policy.uri_prefix = match policy.uri_prefix {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(validate_dead_letter_uri_prefix(trimmed)?)
            }
        }
        None => None,
    };

    if let Some(limit) = policy.max_rejected_rows_per_partition
        && !(1..=MAX_REJECTED_ROWS_PER_PARTITION_LIMIT).contains(&limit)
    {
        return Err(crate::error::ServerError::Validation(format!(
            "dead_letter_policy.max_rejected_rows_per_partition must be between 1 and {MAX_REJECTED_ROWS_PER_PARTITION_LIMIT}"
        )));
    }

    policy.encryption_key_id = match policy.encryption_key_id {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.len() > 128
                || !trimmed
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
            {
                return Err(crate::error::ServerError::Validation(
                    "dead_letter_policy.encryption_key_id must be 1-128 safe ASCII characters ([A-Za-z0-9._:-])"
                        .to_owned(),
                ));
            } else {
                Some(trimmed.to_owned())
            }
        }
        None => None,
    };

    if let Some(ver) = policy.encryption_key_version {
        if ver == 0 {
            return Err(crate::error::ServerError::Validation(
                "dead_letter_policy.encryption_key_version must be >= 1".to_owned(),
            ));
        }
        if policy.encryption_key_id.is_none() {
            return Err(crate::error::ServerError::Validation(
                "dead_letter_policy.encryption_key_version requires encryption_key_id".to_owned(),
            ));
        }
    }

    const MAX_DEAD_LETTER_ALLOWED_COLUMNS: usize = 128;
    if policy.allowed_columns.len() > MAX_DEAD_LETTER_ALLOWED_COLUMNS {
        return Err(crate::error::ServerError::Validation(format!(
            "dead_letter_policy.allowed_columns must not exceed {MAX_DEAD_LETTER_ALLOWED_COLUMNS} columns"
        )));
    }
    let mut normalized_allowed_columns: Vec<String> =
        Vec::with_capacity(policy.allowed_columns.len());
    let mut seen_allowed: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for raw_col in policy.allowed_columns {
        let trimmed = raw_col.trim();
        if trimmed.is_empty()
            || trimmed.len() > 128
            || trimmed
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\'))
        {
            return Err(crate::error::ServerError::Validation(
                "dead_letter_policy.allowed_columns entries must be 1-128 non-whitespace characters without control characters or path separators"
                    .to_owned(),
            ));
        }
        let lowered = trimmed.to_ascii_lowercase();
        if lowered.starts_with("_unbak_") {
            return Err(crate::error::ServerError::Validation(
                "dead_letter_policy.allowed_columns must not include reserved _unbak_* metadata columns"
                    .to_owned(),
            ));
        }
        if seen_allowed.insert(lowered) {
            normalized_allowed_columns.push(trimmed.to_owned());
        }
    }

    if policy.mode == DeadLetterMode::QuarantineContinue {
        if policy.uri_prefix.is_none() {
            return Err(crate::error::ServerError::Validation(
                "dead_letter_policy.uri_prefix is required when mode is quarantine_continue"
                    .to_owned(),
            ));
        }
        if policy.encryption_key_id.is_none() {
            return Err(crate::error::ServerError::Validation(
                "dead_letter_policy.encryption_key_id is required when mode is quarantine_continue (ADR 0008)"
                    .to_owned(),
            ));
        }
        if policy.max_rejected_rows_per_partition.is_none() {
            policy.max_rejected_rows_per_partition = Some(DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION);
        }
    }

    Ok(Some(DeadLetterPolicy {
        mode: policy.mode,
        max_rejected_rows_per_partition: policy.max_rejected_rows_per_partition,
        uri_prefix: policy.uri_prefix,
        encryption_key_id: policy.encryption_key_id,
        encryption_key_version: policy.encryption_key_version,
        allowed_columns: normalized_allowed_columns,
    }))
}

fn validate_dead_letter_uri_prefix(raw: &str) -> crate::error::Result<String> {
    if raw.len() > MAX_DEAD_LETTER_URI_LEN {
        return Err(crate::error::ServerError::Validation(format!(
            "dead_letter_policy.uri_prefix must not exceed {MAX_DEAD_LETTER_URI_LEN} bytes"
        )));
    }
    if raw.contains('?')
        || raw.contains('#')
        || raw.contains('\\')
        || raw.contains("..")
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(crate::error::ServerError::Validation(
            "dead_letter_policy.uri_prefix must not contain query parameters, fragments, backslashes, whitespace, control characters, or '..' segments"
                .to_owned(),
        ));
    }

    let Some((raw_scheme, rest)) = raw.split_once("://") else {
        return Err(crate::error::ServerError::Validation(
            "dead_letter_policy.uri_prefix must use an object-store URI scheme (s3://, gs://, az://, abfs://, or abfss://)"
                .to_owned(),
        ));
    };
    let scheme = raw_scheme.to_ascii_lowercase();
    match scheme.as_str() {
        "s3" | "gs" => {
            let (bucket, prefix) = match rest.split_once('/') {
                Some((b, p)) => (b, p),
                None => (rest, ""),
            };
            if bucket.contains('@') || !is_valid_object_store_bucket(bucket) {
                return Err(crate::error::ServerError::Validation(
                    "dead_letter_policy.uri_prefix contains an invalid bucket name".to_owned(),
                ));
            }
            let normalized_prefix = prefix.trim_matches('/');
            if normalized_prefix.is_empty() {
                Ok(format!("{scheme}://{bucket}/"))
            } else {
                Ok(format!("{scheme}://{bucket}/{normalized_prefix}/"))
            }
        }
        "az" | "abfs" | "abfss" => {
            let _parsed = parse_azure_uri(raw)
                .map_err(crate::error::ServerError::Validation)?
                .ok_or_else(|| {
                    crate::error::ServerError::Validation(
                        "dead_letter_policy.uri_prefix is not a valid Azure object-store URI"
                            .to_owned(),
                    )
                })?;
            if raw.ends_with('/') {
                Ok(raw.to_owned())
            } else {
                Ok(format!("{raw}/"))
            }
        }
        _ => Err(crate::error::ServerError::Validation(
            "dead_letter_policy.uri_prefix must use an object-store URI scheme (s3://, gs://, az://, abfs://, or abfss://); file:// URIs are not permitted via the API"
                .to_owned(),
        )),
    }
}

/// Overflow bucket key used when distinct rejection reason categories exceed
/// [`MAX_REJECTION_REASON_CATEGORIES`].
pub const REJECTION_REASON_OVERFLOW_KEY: &str = "other:additional_reasons";

/// Validate and normalize a single structured rejection reason code (`<stage>:<code_slug>`).
///
/// Enforces a closed ASCII slug grammar so free-form error strings (which might contain
/// unquoted SSNs, emails, MRNs, dates, or JSON payloads) can never enter control-plane metadata.
#[must_use]
pub fn normalize_rejection_reason_code(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some((stage_raw, code_raw)) = trimmed.split_once(':') {
        let stage = stage_raw.trim().to_ascii_lowercase();
        let code = code_raw.trim().to_ascii_lowercase();
        let valid_stage = !stage.is_empty()
            && stage.len() <= 32
            && stage
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'));
        let valid_code = !code.is_empty()
            && code.len() <= 48
            && code
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'));
        if valid_stage && valid_code {
            return format!("{stage}:{code}");
        }
    }
    "data:malformed_record".to_owned()
}

/// Sanitize and bound value-free rejection reason counts before persisting to control-plane state.
#[must_use]
pub fn sanitize_rejection_reasons(
    reasons: &std::collections::BTreeMap<String, u64>,
) -> std::collections::BTreeMap<String, u64> {
    let mut clean: std::collections::BTreeMap<String, u64> = std::collections::BTreeMap::new();
    for (reason, count) in reasons {
        if *count == 0 {
            continue;
        }
        let key = normalize_rejection_reason_code(reason);
        if let Some(existing) = clean.get_mut(&key) {
            *existing = existing.saturating_add(*count);
            continue;
        }
        if clean.len() >= MAX_REJECTION_REASON_CATEGORIES {
            if !clean.contains_key(REJECTION_REASON_OVERFLOW_KEY)
                && let Some((evicted_key, evicted_count)) = clean.pop_last()
            {
                let _ = evicted_key;
                let entry = clean
                    .entry(REJECTION_REASON_OVERFLOW_KEY.to_owned())
                    .or_insert(0);
                *entry = entry.saturating_add(evicted_count);
            }
            let entry = clean
                .entry(REJECTION_REASON_OVERFLOW_KEY.to_owned())
                .or_insert(0);
            *entry = entry.saturating_add(*count);
            continue;
        }
        clean.insert(key, *count);
    }
    clean
}

/// Sanitize and bound dead-letter artifact metadata before persisting to control-plane state.
#[must_use]
pub fn sanitize_dead_letter_artifacts(
    artifacts: &[crate::models::DeadLetterArtifact],
) -> Vec<crate::models::DeadLetterArtifact> {
    artifacts
        .iter()
        .take(MAX_DEAD_LETTER_ARTIFACTS_PER_PARTITION)
        .filter_map(|artifact| {
            let uri = artifact.uri.trim();
            if uri.is_empty()
                || uri.len() > MAX_DEAD_LETTER_URI_LEN
                || uri.contains('?')
                || uri.contains('#')
                || uri.contains('\\')
                || uri.contains("..")
                || uri.chars().any(|c| c.is_whitespace() || c.is_control())
            {
                return None;
            }
            let (raw_scheme, rest) = uri.split_once("://")?;
            let scheme = raw_scheme.to_ascii_lowercase();
            match scheme.as_str() {
                "s3" | "gs" => {
                    let (bucket, path) = rest.split_once('/')?;
                    if bucket.contains('@')
                        || !is_valid_object_store_bucket(bucket)
                        || path.trim_matches('/').is_empty()
                    {
                        return None;
                    }
                }
                "az" | "abfs" | "abfss" => {
                    parse_azure_uri(uri).ok()??;
                }
                _ => return None,
            }
            let key_id = artifact
                .key_id
                .as_deref()
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 128
                        && s.bytes().all(|b| {
                            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')
                        })
                })
                .map(str::to_owned);
            Some(crate::models::DeadLetterArtifact {
                uri: uri.to_owned(),
                row_count: artifact.row_count,
                byte_size: artifact.byte_size,
                key_id,
                key_version: artifact.key_version.filter(|v| *v >= 1),
            })
        })
        .collect()
}

fn normalize_uri_target(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((scheme, rest)) = trimmed.split_once("://") {
        let scheme_lower = scheme.to_ascii_lowercase();
        if scheme_lower == "http" || scheme_lower == "https" {
            let origin = normalize_http_target_origin(trimmed)?;
            return Some(format!("http-origin:{origin}"));
        }
        if scheme_lower == "file" {
            return Some(format!("file:{}", rest.trim_end_matches('/')));
        }
        if is_azure_object_store_scheme(&scheme_lower) {
            let parsed = parse_azure_uri(trimmed).ok()??;
            let container = parsed.container.to_ascii_lowercase();
            return Some(match parsed.uri_account {
                Some(acct) => format!("{}://{container}@{acct}", parsed.scheme),
                None => format!("{}://{container}", parsed.scheme),
            });
        }
        if ALLOWED_MSSQL_BAK_REMOTE_SCHEMES.contains(&scheme_lower.as_str()) {
            if rest.contains(['?', '#', '@', '\\'])
                || rest.chars().any(|c| c.is_whitespace() || c.is_control())
            {
                return None;
            }
            let authority = rest.split('/').next().unwrap_or("");
            if !is_valid_object_store_bucket(authority) {
                return None;
            }
            return Some(format!(
                "{scheme_lower}://{}",
                authority.to_ascii_lowercase()
            ));
        }
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("").trim();
        if authority.is_empty() {
            return None;
        }
        return Some(format!(
            "{scheme_lower}://{}",
            authority.to_ascii_lowercase()
        ));
    }
    Some(format!("local:{}", trimmed.trim_end_matches('/')))
}

fn config_trimmed_str<'a>(config: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    config
        .as_object()
        .and_then(|obj| obj.get(key))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Parse an optional TCP port field (`port`) from a JSON config object, accepting both integer and
/// string representations (`1..=65535`).
///
/// Returns:
/// - `Some(None)` if `port` is absent, `null`, or an empty/whitespace-only string;
/// - `Some(Some(port))` if `port` is a valid TCP port in `1..=65535`;
/// - `None` (fail closed) if `port` is malformed (e.g. `0`, `> 65535`, negative, non-numeric, or
///   an unexpected JSON type).
fn parse_config_optional_port(config: &serde_json::Value) -> Option<Option<u16>> {
    let Some(val) = config.as_object().and_then(|obj| obj.get("port")) else {
        return Some(None);
    };
    if val.is_null() {
        return Some(None);
    }
    if let Some(n) = val.as_u64() {
        let port = u16::try_from(n).ok().filter(|&p| p > 0)?;
        return Some(Some(port));
    }
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return Some(None);
        }
        let port = trimmed.parse::<u16>().ok().filter(|&p| p > 0)?;
        return Some(Some(port));
    }
    None
}

fn normalize_postgres_port(config: &serde_json::Value) -> Option<u16> {
    parse_config_optional_port(config).map(|opt| opt.unwrap_or(5432))
}

/// Parse an optional `sslmode` field from a JSON config object, returning lowercase mode or `None`
/// (fail closed) if a non-string, non-null value is supplied.
fn parse_config_optional_sslmode(config: &serde_json::Value) -> Option<Option<String>> {
    let Some(val) = config.as_object().and_then(|obj| obj.get("sslmode")) else {
        return Some(None);
    };
    if val.is_null() {
        return Some(None);
    }
    let s = val.as_str()?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Some(None);
    }
    Some(Some(trimmed.to_ascii_lowercase()))
}

fn normalize_postgres_sslmode(config: &serde_json::Value) -> Option<String> {
    parse_config_optional_sslmode(config).map(|opt| opt.unwrap_or_else(|| "prefer".to_owned()))
}

/// Resolve an optional HTTP(S) target origin (`scheme://host:port`) across alias keys (ordered by
/// worker precedence).
///
/// Returns:
/// - `Some(None)` if none of `keys` is configured;
/// - `Some(Some(origin))` if all configured keys parse to the exact same canonical origin;
/// - `None` (fail closed) if any configured key is malformed or if two alias keys disagree on
///   scheme, host, or effective port.
fn resolve_consistent_http_origin(
    config: &serde_json::Value,
    keys: &[&str],
) -> Option<Option<String>> {
    let mut resolved: Option<String> = None;
    for &key in keys {
        if let Some(raw) = config_trimmed_str(config, key) {
            let origin = normalize_http_target_origin(raw)?;
            match &resolved {
                Some(prev) if prev != &origin => return None,
                None => resolved = Some(origin),
                Some(_) => {}
            }
        }
    }
    Some(resolved)
}

/// Resolve a required URI/location target across alias keys (ordered by worker precedence),
/// failing closed if none is present, any is invalid, or multiple alias keys disagree.
fn resolve_consistent_uri_target(config: &serde_json::Value, keys: &[&str]) -> Option<String> {
    let mut resolved: Option<String> = None;
    for &key in keys {
        if let Some(raw) = config_trimmed_str(config, key) {
            let target = normalize_uri_target(raw)?;
            match &resolved {
                Some(prev) if prev != &target => return None,
                None => resolved = Some(target),
                Some(_) => {}
            }
        }
    }
    resolved
}

/// Qualify an object-store URI target with cloud-provider host qualifiers (`region` for S3,
/// `account_name` or URI-authority account for Azure Blob/ADLS) that influence the worker's
/// resolved outbound host. Fails closed (`None`) if an Azure target is missing a valid account
/// name (without a custom endpoint) or has conflicting URI-authority and `account_name` values.
fn qualify_object_store_target(
    base_target: String,
    config: &serde_json::Value,
    has_custom_endpoint: bool,
) -> Option<String> {
    if base_target.starts_with("s3://") || base_target.starts_with("s3a://") {
        let region = config_trimmed_str(config, "region")
            .unwrap_or("us-east-1")
            .to_ascii_lowercase();
        Some(format!("{base_target}|region={region}"))
    } else if let Some((scheme, authority)) = base_target
        .split_once("://")
        .filter(|(s, _)| is_azure_object_store_scheme(s))
    {
        let (container, uri_account) = match authority.split_once('@') {
            Some((c, acct)) => (c, Some(acct)),
            None => (authority, None),
        };
        let resolved_account = resolve_azure_account_name(
            uri_account,
            config_trimmed_str(config, "account_name"),
            has_custom_endpoint,
        )
        .ok()?;
        Some(match resolved_account {
            Some(account) => format!("{scheme}://{container}|account={account}"),
            None => format!("{scheme}://{container}"),
        })
    } else {
        Some(base_target)
    }
}

fn extract_ssh_tunnel_binding(config: &serde_json::Value) -> Option<Option<String>> {
    match parse_ssh_tunnel_config(config) {
        Ok(None) => Some(None),
        Ok(Some(tunnel)) => {
            let norm_host = normalize_binding_host(&tunnel.host);
            if norm_host.is_empty() {
                return None;
            }
            Some(Some(format!(
                "{}|fp={}",
                format_host_port(&norm_host, tunnel.port),
                tunnel.host_key_fingerprint
            )))
        }
        Err(_) => None,
    }
}

/// Extract the canonical [`SecretTargetBinding`] for a connection or sink configuration.
///
/// Matches the exact target-key precedence used by `unbak-worker` probes (`host`/`port`/`sslmode`,
/// `url`/`endpoint`, `catalog_url`/`catalog_uri`, `uri`/`backup_uri`/`backup_path`/`path`,
/// `endpoint`/`endpoint_url`, `account_name`, `region`, and optional SSH bastion host/port/host
/// key fingerprint) and fails closed (`None`) whenever required target fields are missing,
/// malformed, or disagree across alias keys.
#[must_use]
pub fn extract_secret_target_binding(
    target_kind: ProbeJobTargetKind,
    connector_kind: &str,
    object_store_url: Option<&str>,
    config: &serde_json::Value,
) -> Option<SecretTargetBinding> {
    let kind = connector_kind.trim().to_ascii_lowercase();
    match (target_kind, kind.as_str()) {
        (ProbeJobTargetKind::Connection, "postgres") => {
            let host = config_trimmed_str(config, "host").map(normalize_binding_host)?;
            if host.is_empty() {
                return None;
            }
            let port = normalize_postgres_port(config)?;
            let sslmode = normalize_postgres_sslmode(config)?;
            let ssh_tunnel = extract_ssh_tunnel_binding(config)?;
            Some(SecretTargetBinding {
                target_kind,
                connector_kind: kind,
                primary_target: format!("{}|sslmode={sslmode}", format_host_port(&host, port)),
                secondary_target: None,
                storage_endpoint: None,
                ssh_tunnel,
            })
        }
        (ProbeJobTargetKind::Connection, "mssql-bak") => {
            let raw_primary = resolve_consistent_uri_target(
                config,
                &["uri", "backup_uri", "backup_path", "path"],
            )?;
            let custom_endpoint =
                resolve_consistent_http_origin(config, &["endpoint", "endpoint_url"])?;
            let primary_target =
                qualify_object_store_target(raw_primary, config, custom_endpoint.is_some())?;
            Some(SecretTargetBinding {
                target_kind,
                connector_kind: kind,
                primary_target,
                secondary_target: custom_endpoint.clone(),
                storage_endpoint: custom_endpoint,
                ssh_tunnel: None,
            })
        }
        (ProbeJobTargetKind::Sink, "clickhouse") => {
            let primary_target = resolve_consistent_http_origin(config, &["url", "endpoint"])??;
            let ssh_tunnel = extract_ssh_tunnel_binding(config)?;
            Some(SecretTargetBinding {
                target_kind,
                connector_kind: kind,
                primary_target,
                secondary_target: None,
                storage_endpoint: None,
                ssh_tunnel,
            })
        }
        (ProbeJobTargetKind::Sink, "iceberg") => {
            let warehouse = object_store_url.map(str::trim).filter(|s| !s.is_empty())?;
            let raw_primary = normalize_uri_target(warehouse)?;
            let secondary_target =
                resolve_consistent_http_origin(config, &["catalog_url", "catalog_uri"])?;
            let storage_endpoint =
                resolve_consistent_http_origin(config, &["endpoint", "endpoint_url"])?;
            let primary_target =
                qualify_object_store_target(raw_primary, config, storage_endpoint.is_some())?;
            Some(SecretTargetBinding {
                target_kind,
                connector_kind: kind,
                primary_target,
                secondary_target,
                storage_endpoint,
                ssh_tunnel: None,
            })
        }
        _ => None,
    }
}

/// Returns `true` if a connection or sink update changes the connector kind, target scheme/host/port,
/// TLS mode (`sslmode`), or any target-directing field (`host`, `port`, `sslmode`, `url`,
/// `endpoint`, `endpoint_url`, `catalog_url`, `catalog_uri`, `uri`, `backup_uri`, `backup_path`,
/// `path`, `account_name`, `region`, `object_store_url`).
#[must_use]
pub fn target_endpoint_changed(
    target_kind: ProbeJobTargetKind,
    existing_kind: &str,
    existing_url: Option<&str>,
    existing_config: &serde_json::Value,
    next_kind: &str,
    next_url: Option<&str>,
    next_config: &serde_json::Value,
) -> bool {
    if !existing_kind.trim().eq_ignore_ascii_case(next_kind.trim()) {
        return true;
    }
    if existing_url.map(str::trim) != next_url.map(str::trim) {
        return true;
    }
    for key in [
        "host",
        "url",
        "endpoint",
        "endpoint_url",
        "catalog_url",
        "catalog_uri",
        "uri",
        "backup_uri",
        "backup_path",
        "path",
        "account_name",
        "region",
        "ssh_tunnel_method",
        "ssh_tunnel_host",
        "ssh_tunnel_user",
        "ssh_tunnel_host_key_fingerprint",
    ] {
        if config_trimmed_str(existing_config, key) != config_trimmed_str(next_config, key) {
            return true;
        }
    }
    let ssh_port_changed = match (
        parse_ssh_tunnel_port(existing_config),
        parse_ssh_tunnel_port(next_config),
    ) {
        (Ok(a), Ok(b)) => a != b,
        _ => true,
    };
    if ssh_port_changed {
        return true;
    }
    let is_postgres = target_kind == ProbeJobTargetKind::Connection
        && existing_kind.trim().eq_ignore_ascii_case("postgres");
    let port_changed = if is_postgres {
        match (
            normalize_postgres_port(existing_config),
            normalize_postgres_port(next_config),
        ) {
            (Some(a), Some(b)) => a != b,
            _ => true,
        }
    } else {
        match (
            parse_config_optional_port(existing_config),
            parse_config_optional_port(next_config),
        ) {
            (Some(a), Some(b)) => a != b,
            _ => true,
        }
    };
    if port_changed {
        return true;
    }
    let sslmode_changed = if is_postgres {
        match (
            normalize_postgres_sslmode(existing_config),
            normalize_postgres_sslmode(next_config),
        ) {
            (Some(a), Some(b)) => a != b,
            _ => true,
        }
    } else {
        match (
            parse_config_optional_sslmode(existing_config),
            parse_config_optional_sslmode(next_config),
        ) {
            (Some(a), Some(b)) => a != b,
            _ => true,
        }
    };
    if sslmode_changed {
        return true;
    }
    let existing_binding =
        extract_secret_target_binding(target_kind, existing_kind, existing_url, existing_config);
    let next_binding = extract_secret_target_binding(target_kind, next_kind, next_url, next_config);
    existing_binding != next_binding
}

/// Default number of audit entries returned by `GET /api/audit` when `limit` is omitted.
pub const DEFAULT_AUDIT_PAGE_LIMIT: usize = 100;

/// Maximum number of audit entries returned by a single `GET /api/audit` page request.
pub const MAX_AUDIT_PAGE_LIMIT: usize = 500;

/// Maximum number of audit entries returned by a single `GET /api/audit/export` request.
pub const MAX_AUDIT_EXPORT_LIMIT: usize = 10_000;

/// Maximum response payload size (16 MiB) returned by a single `GET /api/audit/export` request.
///
/// Each signed `AuditEntry` is ~5.5 KB (including base64 `ML-DSA-65` signatures); capping the
/// serialized response body prevents excessive per-request memory allocation alongside the
/// per-server export concurrency semaphore.
pub const MAX_AUDIT_EXPORT_BYTES: usize = 16 * 1024 * 1024;

/// Maximum number of CSV rows returned by a single `GET /api/usage/export` request.
pub const MAX_USAGE_EXPORT_LIMIT: usize = 10_000;

/// Maximum response payload size (16 MiB) returned by a single `GET /api/usage/export` request.
pub const MAX_USAGE_EXPORT_BYTES: usize = 16 * 1024 * 1024;

/// Default lookback window (in days) when `from` is omitted from usage report queries.
pub const DEFAULT_USAGE_RANGE_DAYS: i64 = 30;

/// Maximum character length of a personal API token name.
pub const MAX_API_TOKEN_NAME_LEN: usize = 80;

/// Maximum number of simultaneous active personal API tokens permitted per user.
pub const MAX_ACTIVE_API_TOKENS_PER_USER: usize = 25;

/// Maximum number of historical revoked or expired personal API token records retained in memory
/// per user (full immutable token creation and revocation history remains in the signed audit log).
pub const MAX_RETAINED_INACTIVE_API_TOKENS_PER_USER: usize = 100;

/// Allowed expiration presets (in days) for personal API tokens.
pub const ALLOWED_API_TOKEN_TTL_DAYS: &[u16] = &[7, 30, 90, 180, 365];

/// Server maximum TTL (in days) for personal API tokens.
pub const MAX_API_TOKEN_TTL_DAYS: u16 = 365;

/// Separate revocation counts returned by [`MetadataStore::change_own_password`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PasswordChangeRevocations {
    /// Number of previously active interactive bearer sessions revoked.
    pub revoked_sessions: u32,
    /// Number of previously active personal API tokens revoked.
    pub revoked_api_tokens: u32,
}

/// Maximum number of outbound notification channels persisted per control-plane instance.
pub const MAX_NOTIFICATION_CHANNELS: usize = 128;

/// Immutable, pre-indexed snapshot of enabled outbound notification channels published by a
/// [`MetadataStore`] whenever channel configuration changes.
///
/// Channels within each [`RealtimeEventKind`] bucket are pre-sorted in `(created_at, id)` order so
/// the notification dispatcher can route events without acquiring the global store lock or
/// re-sorting channels per event.
#[derive(Debug, Clone)]
pub struct NotificationRoutingSnapshot {
    subscription_mask: NotificationSubscriptionMask,
    channels_by_kind: [Vec<NotificationChannel>; RealtimeEventKind::COUNT],
    enabled_channel_ids: Vec<Uuid>,
}

impl Default for NotificationRoutingSnapshot {
    fn default() -> Self {
        Self::empty()
    }
}

impl NotificationRoutingSnapshot {
    /// Construct an empty routing snapshot with no enabled subscribers.
    #[must_use]
    pub fn empty() -> Self {
        Self {
            subscription_mask: NotificationSubscriptionMask::EMPTY,
            channels_by_kind: std::array::from_fn(|_| Vec::new()),
            enabled_channel_ids: Vec::new(),
        }
    }

    /// Build a routing snapshot from all configured channels, retaining only enabled channels and
    /// indexing them by [`RealtimeEventKind`] in deterministic `(created_at, id)` order.
    #[must_use]
    pub fn from_channels<'a>(channels: impl IntoIterator<Item = &'a NotificationChannel>) -> Self {
        let mut enabled: Vec<&NotificationChannel> =
            channels.into_iter().filter(|c| c.enabled).collect();
        enabled.sort_by_key(|c| (c.created_at, c.id));

        let mut enabled_channel_ids: Vec<Uuid> = enabled.iter().map(|c| c.id).collect();
        enabled_channel_ids.sort_unstable();
        enabled_channel_ids.dedup();

        let mut subscription_mask = NotificationSubscriptionMask::EMPTY;
        let mut channels_by_kind: [Vec<NotificationChannel>; RealtimeEventKind::COUNT] =
            std::array::from_fn(|_| Vec::new());

        for channel in enabled {
            let mut insert_kind = |k: RealtimeEventKind| {
                let bucket = &mut channels_by_kind[k.index()];
                if bucket.last().is_none_or(|prev| prev.id != channel.id) {
                    subscription_mask.insert(k);
                    bucket.push(channel.clone());
                }
            };
            for &kind in &channel.events {
                insert_kind(kind);
                if kind == RealtimeEventKind::SchemaDriftDetected {
                    insert_kind(RealtimeEventKind::SchemaDriftBreaking);
                    insert_kind(RealtimeEventKind::SchemaDriftNonBreaking);
                }
            }
        }

        Self {
            subscription_mask,
            channels_by_kind,
            enabled_channel_ids,
        }
    }

    /// Return the compact bitmask of [`RealtimeEventKind`] variants with at least one enabled
    /// subscriber in this snapshot.
    #[must_use]
    pub const fn subscription_mask(&self) -> NotificationSubscriptionMask {
        self.subscription_mask
    }

    /// Return `true` if at least one enabled channel in this snapshot subscribes to `kind`.
    #[must_use]
    pub const fn is_subscribed(&self, kind: RealtimeEventKind) -> bool {
        self.subscription_mask.contains(kind)
    }

    /// Return `true` if `channel_id` is present as an enabled channel in this snapshot.
    #[must_use]
    pub fn contains_channel(&self, channel_id: Uuid) -> bool {
        self.enabled_channel_ids.binary_search(&channel_id).is_ok()
    }

    /// Return the pre-sorted slice of enabled channels subscribed to `kind` in `(created_at, id)`
    /// order.
    #[must_use]
    pub fn channels_for(&self, kind: RealtimeEventKind) -> &[NotificationChannel] {
        &self.channels_by_kind[kind.index()]
    }
}

/// Read-only subscription to a store's live [`NotificationRoutingSnapshot`] stream and paired
/// lock-free [`NotificationSubscriptionFilter`].
#[derive(Debug, Clone)]
pub struct NotificationRoutingSubscription {
    snapshot_rx: watch::Receiver<Arc<NotificationRoutingSnapshot>>,
    filter: NotificationSubscriptionFilter,
}

impl NotificationRoutingSubscription {
    /// Construct a subscription from a store-owned watch receiver and atomic subscription filter.
    #[must_use]
    pub fn new(
        snapshot_rx: watch::Receiver<Arc<NotificationRoutingSnapshot>>,
        filter: NotificationSubscriptionFilter,
    ) -> Self {
        Self {
            snapshot_rx,
            filter,
        }
    }

    /// Return the latest immutable [`NotificationRoutingSnapshot`] without locking `StoreInner`.
    #[must_use]
    pub fn current_snapshot(&self) -> Arc<NotificationRoutingSnapshot> {
        Arc::clone(&*self.snapshot_rx.borrow())
    }

    /// Wait until the store publishes a newer [`NotificationRoutingSnapshot`] and return it.
    ///
    /// # Errors
    /// Returns [`watch::error::RecvError`] if the store's routing sender has been dropped.
    pub async fn changed(
        &mut self,
    ) -> std::result::Result<Arc<NotificationRoutingSnapshot>, watch::error::RecvError> {
        self.snapshot_rx.changed().await?;
        Ok(Arc::clone(&*self.snapshot_rx.borrow_and_update()))
    }

    /// Return `true` if at least one enabled channel currently subscribes to `kind` via an O(1)
    /// atomic bitmask check.
    #[must_use]
    pub fn is_subscribed(&self, kind: RealtimeEventKind) -> bool {
        self.filter.is_subscribed(kind)
    }

    /// Clone the lightweight [`NotificationSubscriptionFilter`] handle for attachment to an
    /// [`crate::events::EventHub`].
    #[must_use]
    pub fn filter(&self) -> NotificationSubscriptionFilter {
        self.filter.clone()
    }
}

/// Maximum number of recent outbound notification deliveries retained in memory.
pub const MAX_NOTIFICATION_DELIVERIES: usize = 500;

/// Default number of recent notification deliveries returned by `GET /api/notifications/deliveries`.
pub const DEFAULT_NOTIFICATION_DELIVERIES_LIMIT: usize = 50;

/// Maximum character length of a notification channel display name.
pub const MAX_NOTIFICATION_CHANNEL_NAME_LEN: usize = 80;

/// Maximum character length of a notification webhook URL.
pub const MAX_NOTIFICATION_URL_LEN: usize = 2048;

/// Maximum number of explicit pipeline IDs allowed in a notification channel scope filter.
pub const MAX_NOTIFICATION_SCOPE_PIPELINES: usize = 200;

/// Maximum number of validated RFC 5322 email recipients permitted per `email` notification channel.
pub const MAX_NOTIFICATION_EMAIL_RECIPIENTS: usize = 20;

/// Maximum number of custom HTTP headers permitted per `generic_webhook` notification channel.
pub const MAX_WEBHOOK_CUSTOM_HEADERS: usize = 16;

/// Maximum byte length of a custom HTTP header name.
pub const MAX_WEBHOOK_HEADER_NAME_LEN: usize = 128;

/// Maximum byte length of a plain-text custom HTTP header value.
pub const MAX_WEBHOOK_HEADER_VALUE_LEN: usize = 2048;

/// Maximum byte length of an optional secret-backed custom HTTP header prefix (for example `"Bearer "`).
pub const MAX_WEBHOOK_HEADER_PREFIX_LEN: usize = 64;

/// Maximum number of custom top-level JSON payload properties permitted per `generic_webhook` channel.
pub const MAX_WEBHOOK_PAYLOAD_PROPERTIES: usize = 32;

/// Maximum character length of a custom JSON payload property key.
pub const MAX_WEBHOOK_PAYLOAD_KEY_LEN: usize = 128;

/// Maximum byte length of a custom JSON payload property value template.
pub const MAX_WEBHOOK_PAYLOAD_VALUE_TEMPLATE_LEN: usize = 2048;

/// Maximum byte length of a single RFC 5322 email address (RFC 5321 path limit).
pub const MAX_EMAIL_ADDRESS_LEN: usize = 254;

/// Maximum character length of a workspace SMTP relay hostname.
pub const MAX_SMTP_HOST_LEN: usize = 255;

/// Maximum character length of a workspace SMTP relay authentication username.
pub const MAX_SMTP_USERNAME_LEN: usize = 256;

/// Maximum UTF-8 byte length persisted for a redacted notification request payload preview (4 KiB).
pub const MAX_NOTIFICATION_PAYLOAD_PREVIEW_BYTES: usize = 4096;

/// Maximum UTF-8 byte length persisted for a sanitized notification receiver response snippet (1 KiB).
pub const MAX_NOTIFICATION_RESPONSE_SNIPPET_BYTES: usize = 1024;

/// Validate and normalize a notification channel name.
///
/// # Errors
/// Returns [`ServerError::Validation`] if empty, longer than [`MAX_NOTIFICATION_CHANNEL_NAME_LEN`],
/// or containing control characters.
pub fn validate_notification_channel_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(
            "notification channel name must be non-empty".to_owned(),
        ));
    }
    if trimmed.chars().count() > MAX_NOTIFICATION_CHANNEL_NAME_LEN {
        return Err(ServerError::Validation(format!(
            "notification channel name must be at most {MAX_NOTIFICATION_CHANNEL_NAME_LEN} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ServerError::Validation(
            "notification channel name must not contain control characters".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Validate a production outbound webhook URL (must use `https://`, have a valid host, and never
/// embed credentials in the URL authority).
///
/// # Errors
/// Returns [`ServerError::Validation`] if the URL is empty, exceeds [`MAX_NOTIFICATION_URL_LEN`],
/// does not use `https://`, embeds credentials, or cannot be parsed.
pub fn validate_notification_webhook_url(raw: &str) -> Result<String> {
    validate_notification_webhook_url_inner(raw, |scheme| scheme == "https")
}

/// Validate an outbound webhook URL, optionally permitting `http://` when `allow_http_for_tests`
/// is `true` (used by draft-channel test delivery against local loopback servers).
///
/// # Errors
/// Returns [`ServerError::Validation`] if the URL is empty, exceeds [`MAX_NOTIFICATION_URL_LEN`],
/// contains control characters, cannot be parsed, uses a disallowed scheme, embeds credentials,
/// or lacks a valid host.
#[cfg(any(test, feature = "test-support"))]
pub(crate) fn validate_notification_webhook_url_with_options(
    raw: &str,
    allow_http_for_tests: bool,
) -> Result<String> {
    validate_notification_webhook_url_inner(raw, |scheme| {
        scheme == "https" || (allow_http_for_tests && scheme == "http")
    })
}

fn validate_notification_webhook_url_inner(
    raw: &str,
    scheme_allowed: impl FnOnce(&str) -> bool,
) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(
            "notification webhook URL must be non-empty".to_owned(),
        ));
    }
    if trimmed.len() > MAX_NOTIFICATION_URL_LEN {
        return Err(ServerError::Validation(format!(
            "notification webhook URL must be at most {MAX_NOTIFICATION_URL_LEN} bytes"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ServerError::Validation(
            "notification webhook URL must not contain control characters".to_owned(),
        ));
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| {
        ServerError::Validation("notification webhook URL must be a valid https:// URL".to_owned())
    })?;
    if !scheme_allowed(parsed.scheme()) {
        return Err(ServerError::Validation(
            "notification webhook URL must use the https:// scheme".to_owned(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ServerError::Validation(
            "notification webhook URL must not embed credentials; bind a signing secret instead"
                .to_owned(),
        ));
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(ServerError::Validation(
            "notification webhook URL must include a valid host".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Validate and deduplicate a notification channel's subscribed [`crate::events::RealtimeEventKind`] list.
///
/// # Errors
/// Returns [`ServerError::Validation`] if the list is empty.
pub fn validate_notification_events(
    events: &[crate::events::RealtimeEventKind],
) -> Result<Vec<crate::events::RealtimeEventKind>> {
    if events.is_empty() {
        return Err(ServerError::Validation(
            "notification channel must subscribe to at least one event kind".to_owned(),
        ));
    }
    let mut deduped = Vec::with_capacity(events.len());
    for &kind in events {
        if !deduped.contains(&kind) {
            deduped.push(kind);
        }
    }
    Ok(deduped)
}

/// Validate and deduplicate a notification channel's optional `pipeline_ids` scope filter.
///
/// An empty list is valid and represents a workspace-wide wildcard.
///
/// # Errors
/// Returns [`ServerError::Validation`] if more than [`MAX_NOTIFICATION_SCOPE_PIPELINES`] unique
/// pipeline IDs are supplied.
pub fn validate_notification_pipeline_ids(pipeline_ids: &[Uuid]) -> Result<Vec<Uuid>> {
    let mut deduped = Vec::with_capacity(pipeline_ids.len());
    for &id in pipeline_ids {
        if !deduped.contains(&id) {
            deduped.push(id);
        }
    }
    if deduped.len() > MAX_NOTIFICATION_SCOPE_PIPELINES {
        return Err(ServerError::Validation(format!(
            "notification channel pipeline scope must have at most {MAX_NOTIFICATION_SCOPE_PIPELINES} pipelines"
        )));
    }
    Ok(deduped)
}

/// Deduplicate a notification channel's optional `environments` scope filter, preserving order.
///
/// An empty list represents a workspace-wide wildcard.
#[must_use]
pub fn validate_notification_environments(
    environments: &[PolicyEnvironment],
) -> Vec<PolicyEnvironment> {
    let mut deduped = Vec::with_capacity(environments.len());
    for &env in environments {
        if !deduped.contains(&env) {
            deduped.push(env);
        }
    }
    deduped
}

/// Validate a single RFC 5322 email address (addr-spec) for use as a notification recipient or
/// workspace SMTP sender, rejecting control characters and header-injection characters.
///
/// # Errors
/// Returns [`ServerError::Validation`] if the address is empty, exceeds [`MAX_EMAIL_ADDRESS_LEN`],
/// contains control/whitespace characters, or fails RFC 5322 parsing via `lettre::Address`.
pub fn validate_email_address(raw: &str, field_label: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(format!(
            "{field_label} must be non-empty"
        )));
    }
    if trimmed.len() > MAX_EMAIL_ADDRESS_LEN {
        return Err(ServerError::Validation(format!(
            "{field_label} must be at most {MAX_EMAIL_ADDRESS_LEN} bytes"
        )));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(ServerError::Validation(format!(
            "{field_label} must not contain whitespace or control characters"
        )));
    }
    let parsed: lettre::Address = trimmed.parse().map_err(|_| {
        ServerError::Validation(format!(
            "{field_label} `{trimmed}` is not a valid RFC 5322 email address"
        ))
    })?;
    Ok(parsed.to_string())
}

/// Validate and case-insensitively deduplicate an `email` notification channel's recipient list.
///
/// # Errors
/// Returns [`ServerError::Validation`] if the list is empty, exceeds
/// [`MAX_NOTIFICATION_EMAIL_RECIPIENTS`] (20), or contains any invalid RFC 5322 email address.
pub fn validate_notification_email_recipients(recipients: &[String]) -> Result<Vec<String>> {
    if recipients.is_empty() {
        return Err(ServerError::Validation(
            "email notification channel must include at least one recipient email address"
                .to_owned(),
        ));
    }
    let mut deduped = Vec::with_capacity(recipients.len().min(MAX_NOTIFICATION_EMAIL_RECIPIENTS));
    for raw in recipients {
        let normalized = validate_email_address(raw, "recipient email address")?;
        if !deduped
            .iter()
            .any(|existing: &String| existing.eq_ignore_ascii_case(&normalized))
        {
            if deduped.len() >= MAX_NOTIFICATION_EMAIL_RECIPIENTS {
                return Err(ServerError::Validation(format!(
                    "email notification channel may have at most {MAX_NOTIFICATION_EMAIL_RECIPIENTS} recipients"
                )));
            }
            deduped.push(normalized);
        }
    }
    Ok(deduped)
}

/// Returns `true` if `name` is a reserved HTTP header name that custom webhook headers must not
/// override (`Host`, `Content-Length`, `Content-Type`, hop-by-hop/framing headers, `Cookie`,
/// `Set-Cookie`, or any `X-Unbak-*` header).
#[must_use]
pub fn is_reserved_webhook_header_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "host"
            | "content-length"
            | "content-type"
            | "transfer-encoding"
            | "connection"
            | "keep-alive"
            | "proxy-connection"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "upgrade"
            | "expect"
            | "cookie"
            | "set-cookie"
    ) || lower.starts_with("x-unbak-")
}

/// Validate a single custom HTTP header name (RFC 7230 token, bounded length, non-reserved).
///
/// # Errors
/// Returns [`ServerError::Validation`] if the header name is empty, exceeds
/// [`MAX_WEBHOOK_HEADER_NAME_LEN`], contains control/whitespace characters, is not a valid HTTP
/// header name, or targets a reserved header (`Host`, `Content-Length`, `Content-Type`, `X-Unbak-*`).
pub fn validate_webhook_header_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(
            "custom header name must be non-empty".to_owned(),
        ));
    }
    if trimmed.len() > MAX_WEBHOOK_HEADER_NAME_LEN {
        return Err(ServerError::Validation(format!(
            "custom header name must be at most {MAX_WEBHOOK_HEADER_NAME_LEN} bytes"
        )));
    }
    if trimmed.bytes().any(|b| b <= 0x20 || b >= 0x7f) {
        return Err(ServerError::Validation(
            "custom header name must contain only valid ASCII HTTP header token characters"
                .to_owned(),
        ));
    }
    if reqwest::header::HeaderName::from_bytes(trimmed.as_bytes()).is_err() {
        return Err(ServerError::Validation(format!(
            "custom header name `{trimmed}` is not a valid HTTP header name"
        )));
    }
    if is_reserved_webhook_header_name(trimmed) {
        return Err(ServerError::Validation(format!(
            "custom header `{trimmed}` is reserved and cannot be overridden (`Host`, `Content-Length`, `Content-Type`, and `X-Unbak-*` are managed by unbak)"
        )));
    }
    Ok(trimmed.to_owned())
}

fn contains_header_control_bytes(raw: &str) -> bool {
    raw.bytes().any(|b| b < 0x20 || b == 0x7f)
}

/// Validate custom HTTP headers for a notification channel.
///
/// # Errors
/// Returns [`ServerError::Validation`] if non-empty headers are supplied for a non-`generic_webhook`
/// channel, if more than [`MAX_WEBHOOK_CUSTOM_HEADERS`] (16) entries are supplied, or if any entry
/// has an invalid/reserved/duplicate header name, control characters, or invalid value/secret_id
/// pairing.
pub fn validate_notification_custom_headers(
    kind: NotificationChannelKind,
    headers: &[WebhookCustomHeader],
) -> Result<Vec<WebhookCustomHeader>> {
    if headers.is_empty() {
        return Ok(Vec::new());
    }
    if kind != NotificationChannelKind::GenericWebhook {
        return Err(ServerError::Validation(
            "custom_headers are only supported for `generic_webhook` notification channels"
                .to_owned(),
        ));
    }
    if headers.len() > MAX_WEBHOOK_CUSTOM_HEADERS {
        return Err(ServerError::Validation(format!(
            "generic webhook channels may configure at most {MAX_WEBHOOK_CUSTOM_HEADERS} custom headers"
        )));
    }
    let mut seen_names = BTreeSet::new();
    let mut validated = Vec::with_capacity(headers.len());
    for header in headers {
        let name = validate_webhook_header_name(&header.name)?;
        let lower = name.to_ascii_lowercase();
        if !seen_names.insert(lower) {
            return Err(ServerError::Validation(format!(
                "duplicate custom header name `{name}`"
            )));
        }
        match (&header.value, header.secret_id) {
            (Some(_), Some(_)) => {
                return Err(ServerError::Validation(format!(
                    "custom header `{name}` must specify either `value` or `secret_id`, not both"
                )));
            }
            (None, None) => {
                return Err(ServerError::Validation(format!(
                    "custom header `{name}` must specify either `value` or `secret_id`"
                )));
            }
            (Some(raw_value), None) => {
                if header
                    .value_prefix
                    .as_deref()
                    .is_some_and(|p| !p.is_empty())
                {
                    return Err(ServerError::Validation(format!(
                        "custom header `{name}` may only set `value_prefix` when backed by `secret_id`"
                    )));
                }
                if contains_header_control_bytes(raw_value) {
                    return Err(ServerError::Validation(format!(
                        "custom header `{name}` value must not contain control characters or CRLF"
                    )));
                }
                if raw_value.trim().is_empty() {
                    return Err(ServerError::Validation(format!(
                        "custom header `{name}` value must be non-empty"
                    )));
                }
                if raw_value.len() > MAX_WEBHOOK_HEADER_VALUE_LEN {
                    return Err(ServerError::Validation(format!(
                        "custom header `{name}` value must be at most {MAX_WEBHOOK_HEADER_VALUE_LEN} bytes"
                    )));
                }
                if reqwest::header::HeaderValue::from_str(raw_value).is_err() {
                    return Err(ServerError::Validation(format!(
                        "custom header `{name}` value contains invalid HTTP header bytes"
                    )));
                }
                validated.push(WebhookCustomHeader {
                    name,
                    value: Some(raw_value.clone()),
                    secret_id: None,
                    value_prefix: None,
                });
            }
            (None, Some(secret_id)) => {
                let normalized_prefix = match header.value_prefix.as_deref() {
                    None | Some("") => None,
                    Some(prefix) => {
                        if prefix.len() > MAX_WEBHOOK_HEADER_PREFIX_LEN {
                            return Err(ServerError::Validation(format!(
                                "custom header `{name}` value_prefix must be at most {MAX_WEBHOOK_HEADER_PREFIX_LEN} bytes"
                            )));
                        }
                        if contains_header_control_bytes(prefix) {
                            return Err(ServerError::Validation(format!(
                                "custom header `{name}` value_prefix must not contain control characters or CRLF"
                            )));
                        }
                        if reqwest::header::HeaderValue::from_str(prefix).is_err() {
                            return Err(ServerError::Validation(format!(
                                "custom header `{name}` value_prefix contains invalid HTTP header bytes"
                            )));
                        }
                        Some(prefix.to_owned())
                    }
                };
                validated.push(WebhookCustomHeader {
                    name,
                    value: None,
                    secret_id: Some(secret_id),
                    value_prefix: normalized_prefix,
                });
            }
        }
    }
    Ok(validated)
}

/// Validate custom top-level JSON payload properties for a notification channel.
///
/// # Errors
/// Returns [`ServerError::Validation`] if non-empty properties are supplied for a
/// non-`generic_webhook` channel, if more than [`MAX_WEBHOOK_PAYLOAD_PROPERTIES`] (32) entries are
/// supplied, or if any key is empty, duplicated, too long, or contains control characters.
pub fn validate_notification_payload_properties(
    kind: NotificationChannelKind,
    properties: &[WebhookPayloadProperty],
) -> Result<Vec<WebhookPayloadProperty>> {
    if properties.is_empty() {
        return Ok(Vec::new());
    }
    if kind != NotificationChannelKind::GenericWebhook {
        return Err(ServerError::Validation(
            "payload_properties are only supported for `generic_webhook` notification channels"
                .to_owned(),
        ));
    }
    if properties.len() > MAX_WEBHOOK_PAYLOAD_PROPERTIES {
        return Err(ServerError::Validation(format!(
            "generic webhook channels may configure at most {MAX_WEBHOOK_PAYLOAD_PROPERTIES} custom payload properties"
        )));
    }
    let mut seen_keys = BTreeSet::new();
    let mut validated = Vec::with_capacity(properties.len());
    for prop in properties {
        let key = prop.key.trim();
        if key.is_empty() {
            return Err(ServerError::Validation(
                "custom payload property key must be non-empty".to_owned(),
            ));
        }
        if key.chars().count() > MAX_WEBHOOK_PAYLOAD_KEY_LEN {
            return Err(ServerError::Validation(format!(
                "custom payload property key `{key}` must be at most {MAX_WEBHOOK_PAYLOAD_KEY_LEN} characters"
            )));
        }
        if key.chars().any(char::is_control) {
            return Err(ServerError::Validation(
                "custom payload property key must not contain control characters".to_owned(),
            ));
        }
        if matches!(key, "__proto__" | "constructor" | "prototype") {
            return Err(ServerError::Validation(format!(
                "custom payload property key `{key}` is not permitted"
            )));
        }
        if !seen_keys.insert(key.to_owned()) {
            return Err(ServerError::Validation(format!(
                "duplicate custom payload property key `{key}`"
            )));
        }
        if prop.value_template.len() > MAX_WEBHOOK_PAYLOAD_VALUE_TEMPLATE_LEN {
            return Err(ServerError::Validation(format!(
                "custom payload property `{key}` value_template must be at most {MAX_WEBHOOK_PAYLOAD_VALUE_TEMPLATE_LEN} bytes"
            )));
        }
        if prop
            .value_template
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
        {
            return Err(ServerError::Validation(format!(
                "custom payload property `{key}` value_template must not contain control characters"
            )));
        }
        validated.push(WebhookPayloadProperty {
            key: key.to_owned(),
            value_template: prop.value_template.clone(),
        });
    }
    Ok(validated)
}

/// Validate a workspace SMTP relay hostname.
///
/// # Errors
/// Returns [`ServerError::Validation`] if empty, longer than [`MAX_SMTP_HOST_LEN`], or containing
/// whitespace, control characters, scheme prefixes, or path/authority delimiters.
pub fn validate_smtp_host(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(
            "SMTP relay host must be non-empty".to_owned(),
        ));
    }
    if trimmed.chars().count() > MAX_SMTP_HOST_LEN {
        return Err(ServerError::Validation(format!(
            "SMTP relay host must be at most {MAX_SMTP_HOST_LEN} characters"
        )));
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '@' | '?' | '#'))
    {
        return Err(ServerError::Validation(
            "SMTP relay host must be a bare hostname or IP address without scheme, path, or credentials"
                .to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Validate a workspace SMTP relay TCP port (`1..=65535`).
///
/// # Errors
/// Returns [`ServerError::Validation`] if `port == 0`.
pub fn validate_smtp_port(port: u16) -> Result<u16> {
    if port == 0 {
        return Err(ServerError::Validation(
            "SMTP relay port must be between 1 and 65535".to_owned(),
        ));
    }
    Ok(port)
}

/// Validate an optional workspace SMTP relay username.
///
/// # Errors
/// Returns [`ServerError::Validation`] if longer than [`MAX_SMTP_USERNAME_LEN`] or containing
/// control characters.
pub fn validate_smtp_username(raw: Option<&str>) -> Result<Option<String>> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_SMTP_USERNAME_LEN {
        return Err(ServerError::Validation(format!(
            "SMTP username must be at most {MAX_SMTP_USERNAME_LEN} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ServerError::Validation(
            "SMTP username must not contain control characters".to_owned(),
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

/// Minimum interval (in seconds) between consecutive `last_used_at` updates for the same
/// personal API token (5 minutes) so read-heavy traffic does not contend on writes.
pub const API_TOKEN_LAST_USED_THROTTLE_SECS: i64 = 300;

/// Minimum interval (in seconds) between consecutive `last_seen_at` updates for the same
/// interactive session (5 minutes), matching [`API_TOKEN_LAST_USED_THROTTLE_SECS`].
pub const SESSION_LAST_SEEN_THROTTLE_SECS: i64 = API_TOKEN_LAST_USED_THROTTLE_SECS;

/// Maximum character length stored for a sanitized interactive session device summary.
pub const MAX_SESSION_DEVICE_LEN: usize = 128;

/// Maximum character length accepted when parsing an interactive session client IP address.
pub const MAX_SESSION_CLIENT_IP_LEN: usize = 64;

/// Sanitized client metadata captured when minting an interactive login session.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionClientMetadata {
    /// Raw or pre-sanitized `User-Agent` header value (sanitized before storage).
    pub user_agent: Option<String>,
    /// Raw or pre-sanitized client IP address (validated and canonicalized before storage).
    pub client_ip: Option<String>,
}

fn sanitize_header_text(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut prev_ws = true;
    let mut count = 0usize;
    for ch in raw.chars() {
        if count >= max_len {
            break;
        }
        if ch.is_control() || matches!(ch, '<' | '>' | '"' | '\'' | '`' | '\\') {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                count += 1;
                prev_ws = true;
            }
            continue;
        }
        out.push(ch);
        count += 1;
        prev_ws = false;
    }
    out.trim_end().to_owned()
}

fn extract_product_major(ua: &str, marker: &str) -> Option<String> {
    let (_, rest) = ua.split_once(marker)?;
    let digits: String = rest
        .chars()
        .take_while(char::is_ascii_digit)
        .take(8)
        .collect();
    if digits.is_empty() {
        None
    } else {
        Some(digits)
    }
}

fn extract_product_version(ua: &str, marker: &str) -> Option<String> {
    let (_, rest) = ua.split_once(marker)?;
    let ver: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .take(16)
        .collect();
    if ver.is_empty() { None } else { Some(ver) }
}

/// Parse and sanitize a `User-Agent` header into a bounded, human-readable device summary.
#[must_use]
pub fn summarize_user_agent(raw: Option<&str>) -> String {
    let Some(raw) = raw else {
        return "Unknown browser".to_owned();
    };
    let cleaned = sanitize_header_text(raw, 512);
    if cleaned.is_empty() {
        return "Unknown browser".to_owned();
    }

    let browser = if let Some(v) = extract_product_major(&cleaned, "Edg/")
        .or_else(|| extract_product_major(&cleaned, "EdgA/"))
        .or_else(|| extract_product_major(&cleaned, "EdgiOS/"))
    {
        Some(format!("Edge {v}"))
    } else if let Some(v) = extract_product_major(&cleaned, "OPR/") {
        Some(format!("Opera {v}"))
    } else if let Some(v) = extract_product_major(&cleaned, "Firefox/")
        .or_else(|| extract_product_major(&cleaned, "FxiOS/"))
    {
        Some(format!("Firefox {v}"))
    } else if let Some(v) = extract_product_major(&cleaned, "Chrome/")
        .or_else(|| extract_product_major(&cleaned, "CriOS/"))
    {
        Some(format!("Chrome {v}"))
    } else if cleaned.contains("Safari/") {
        if let Some(v) = extract_product_major(&cleaned, "Version/") {
            Some(format!("Safari {v}"))
        } else {
            Some("Safari".to_owned())
        }
    } else if let Some(v) = extract_product_version(&cleaned, "curl/") {
        Some(format!("curl {v}"))
    } else {
        extract_product_version(&cleaned, "unbak-cli/").map(|v| format!("unbak-cli {v}"))
    };

    let os = if cleaned.contains("iPhone") || cleaned.contains("iPad") {
        Some("iOS")
    } else if cleaned.contains("Android") {
        Some("Android")
    } else if cleaned.contains("Windows") {
        Some("Windows")
    } else if cleaned.contains("Macintosh") || cleaned.contains("Mac OS X") {
        Some("macOS")
    } else if cleaned.contains("Ubuntu") {
        Some("Ubuntu Linux")
    } else if cleaned.contains("Linux") {
        Some("Linux")
    } else {
        None
    };

    let summary = match (browser, os) {
        (Some(b), Some(o)) => format!("{b} on {o}"),
        (Some(b), None) => b,
        (None, Some(o)) => format!("Browser on {o}"),
        (None, None) => cleaned,
    };

    sanitize_header_text(&summary, MAX_SESSION_DEVICE_LEN)
}

/// Validate, bound, and canonicalize a client IP address string (returns `None` if invalid).
#[must_use]
pub fn sanitize_client_ip(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let first_hop = raw.split(',').next()?.trim();
    if first_hop.is_empty() || first_hop.len() > MAX_SESSION_CLIENT_IP_LEN {
        return None;
    }
    if first_hop.chars().any(char::is_control) {
        return None;
    }
    if let Ok(ip) = first_hop.parse::<std::net::IpAddr>() {
        return Some(ip.to_string());
    }
    if let Ok(sock) = first_hop.parse::<std::net::SocketAddr>() {
        return Some(sock.ip().to_string());
    }
    let unbracketed = first_hop
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'));
    if let Some(inner) = unbracketed
        && let Ok(ip) = inner.parse::<std::net::IpAddr>()
    {
        return Some(ip.to_string());
    }
    None
}

/// Validate and normalize optional permission-subset `scopes` for a personal API token.
///
/// - `None` returns `Ok(None)` (legacy/unscoped full live-permission inheritance).
/// - `Some([])` is rejected with [`ServerError::Validation`].
/// - Any permission not present in `caller_effective` is rejected with [`ServerError::Validation`].
/// - Duplicate permissions are deduplicated and returned in canonical [`Permission`] order.
///
/// # Errors
/// Returns [`ServerError::Validation`] if `scopes` is empty or contains any permission not held by
/// the caller.
pub fn validate_api_token_scopes(
    requested: Option<&[Permission]>,
    caller_effective: &[Permission],
) -> Result<Option<Vec<Permission>>> {
    let Some(list) = requested else {
        return Ok(None);
    };
    if list.is_empty() {
        return Err(ServerError::Validation(
            "scopes must contain at least one permission when provided".to_owned(),
        ));
    }
    let effective_set: std::collections::BTreeSet<Permission> =
        caller_effective.iter().copied().collect();
    let mut normalized = std::collections::BTreeSet::new();
    let mut missing = Vec::new();
    for &perm in list {
        if !effective_set.contains(&perm) {
            if !missing.contains(&perm) {
                missing.push(perm);
            }
        } else {
            normalized.insert(perm);
        }
    }
    if !missing.is_empty() {
        let names: Vec<&'static str> = missing.iter().map(|p| p.as_str()).collect();
        return Err(ServerError::Validation(format!(
            "cannot grant scopes outside your effective permissions: {}",
            names.join(", ")
        )));
    }
    Ok(Some(normalized.into_iter().collect()))
}

/// Validate and normalize a [`CreateApiTokenRequest`] name and expiration duration.
///
/// # Errors
/// Returns [`ServerError::Validation`] if the trimmed name is empty, exceeds
/// [`MAX_API_TOKEN_NAME_LEN`], contains control characters, or if `expires_in_days` is not one of
/// [`ALLOWED_API_TOKEN_TTL_DAYS`] or exceeds [`MAX_API_TOKEN_TTL_DAYS`].
pub fn validate_api_token_request(name: &str, expires_in_days: u16) -> Result<(String, i64)> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(
            "token name must be non-empty".to_owned(),
        ));
    }
    if trimmed.chars().count() > MAX_API_TOKEN_NAME_LEN {
        return Err(ServerError::Validation(format!(
            "token name must be at most {MAX_API_TOKEN_NAME_LEN} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ServerError::Validation(
            "token name must not contain control characters".to_owned(),
        ));
    }
    if expires_in_days > MAX_API_TOKEN_TTL_DAYS
        || !ALLOWED_API_TOKEN_TTL_DAYS.contains(&expires_in_days)
    {
        return Err(ServerError::Validation(
            "expires_in_days must be one of 7, 30, 90, 180, or 365 days".to_owned(),
        ));
    }
    Ok((trimmed.to_owned(), i64::from(expires_in_days) * 24))
}

/// Maximum length for an OAuth2 application name.
pub const MAX_OAUTH_APPLICATION_NAME_LEN: usize = 80;

/// Maximum length for an OAuth2 application description.
pub const MAX_OAUTH_APPLICATION_DESCRIPTION_LEN: usize = 256;

/// Maximum number of active workspace OAuth2 applications.
pub const MAX_ACTIVE_OAUTH_APPLICATIONS: usize = 200;

/// Validate and normalize an OAuth2 application name.
///
/// # Errors
/// Returns [`ServerError::Validation`] if the trimmed name is empty, exceeds
/// [`MAX_OAUTH_APPLICATION_NAME_LEN`], or contains control characters.
pub fn validate_oauth_application_name(name: &str) -> Result<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(
            "application name must be non-empty".to_owned(),
        ));
    }
    if trimmed.chars().count() > MAX_OAUTH_APPLICATION_NAME_LEN {
        return Err(ServerError::Validation(format!(
            "application name must be at most {MAX_OAUTH_APPLICATION_NAME_LEN} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ServerError::Validation(
            "application name must not contain control characters".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Validate and normalize an optional OAuth2 application description.
///
/// # Errors
/// Returns [`ServerError::Validation`] if the description exceeds
/// [`MAX_OAUTH_APPLICATION_DESCRIPTION_LEN`] or contains control characters.
pub fn validate_oauth_application_description(description: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = description else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_OAUTH_APPLICATION_DESCRIPTION_LEN {
        return Err(ServerError::Validation(format!(
            "application description must be at most {MAX_OAUTH_APPLICATION_DESCRIPTION_LEN} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(ServerError::Validation(
            "application description must not contain control characters".to_owned(),
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

/// Validate an OAuth2 application's short-lived access token TTL in minutes (`5..=60`, default `15`).
///
/// # Errors
/// Returns [`ServerError::Validation`] if `ttl_minutes` is outside `5..=60`.
pub fn validate_oauth_application_ttl_minutes(ttl_minutes: Option<u16>) -> Result<u16> {
    let ttl = ttl_minutes.unwrap_or(DEFAULT_OAUTH_APPLICATION_TOKEN_TTL_MINUTES);
    if !(MIN_OAUTH_APPLICATION_TOKEN_TTL_MINUTES..=MAX_OAUTH_APPLICATION_TOKEN_TTL_MINUTES)
        .contains(&ttl)
    {
        return Err(ServerError::Validation(format!(
            "token_ttl_minutes must be between {MIN_OAUTH_APPLICATION_TOKEN_TTL_MINUTES} and {MAX_OAUTH_APPLICATION_TOKEN_TTL_MINUTES} minutes"
        )));
    }
    Ok(ttl)
}

/// Validate an OAuth2 secret rotation overlap window in minutes (`0..=60`).
///
/// # Errors
/// Returns [`ServerError::Validation`] if `overlap_minutes` exceeds [`MAX_OAUTH_SECRET_OVERLAP_MINUTES`].
pub fn validate_oauth_rotation_overlap_minutes(overlap_minutes: u16) -> Result<u16> {
    if overlap_minutes > MAX_OAUTH_SECRET_OVERLAP_MINUTES {
        return Err(ServerError::Validation(format!(
            "overlap_minutes must be between 0 and {MAX_OAUTH_SECRET_OVERLAP_MINUTES} minutes"
        )));
    }
    Ok(overlap_minutes)
}

/// Validate explicit permission scopes for a workspace OAuth2 application.
///
/// Enforces deny-by-default least privilege:
/// - Must contain at least one permission.
/// - Cannot include `users:manage`, `roles:manage`, or `samples:unmask` (applications cannot
///   manage users, roles, or other applications, nor unmask raw PII samples).
/// - Every requested permission must be within `caller_effective` to prevent privilege escalation.
///
/// # Errors
/// Returns [`ServerError::Validation`] if scopes are empty, contain disallowed administrative
/// or human-only permissions, or exceed `caller_effective`.
pub fn validate_oauth_application_scopes(
    requested: &[Permission],
    caller_effective: &[Permission],
) -> Result<Vec<Permission>> {
    if requested.is_empty() {
        return Err(ServerError::Validation(
            "scopes must contain at least one permission".to_owned(),
        ));
    }
    let effective_set: BTreeSet<Permission> = caller_effective.iter().copied().collect();
    let mut normalized = BTreeSet::new();
    let mut disallowed = Vec::new();
    let mut missing = Vec::new();
    for &perm in requested {
        if !is_oauth_application_allowed_permission(perm) {
            if !disallowed.contains(&perm) {
                disallowed.push(perm);
            }
            continue;
        }
        if !effective_set.contains(&perm) {
            if !missing.contains(&perm) {
                missing.push(perm);
            }
        } else {
            normalized.insert(perm);
        }
    }
    if !disallowed.is_empty() {
        let names: Vec<&'static str> = disallowed.iter().map(|p| p.as_str()).collect();
        return Err(ServerError::Validation(format!(
            "OAuth2 applications cannot be granted user/role/application management or raw-sample unmasking permissions: {}",
            names.join(", ")
        )));
    }
    if !missing.is_empty() {
        let names: Vec<&'static str> = missing.iter().map(|p| p.as_str()).collect();
        return Err(ServerError::Validation(format!(
            "cannot grant scopes outside your effective permissions: {}",
            names.join(", ")
        )));
    }
    Ok(normalized.into_iter().collect())
}

/// Sort direction for [`MetadataStore::list_audit`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum AuditSortOrder {
    /// Chronological oldest-first order (default, ascending by `seq`).
    #[default]
    Asc,
    /// Reverse-chronological newest-first order (descending by `seq`).
    Desc,
}

/// Filter and pagination parameters for [`MetadataStore::list_audit`] and
/// [`MetadataStore::list_audit_export`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AuditListParams {
    /// Maximum number of entries to return (clamped to `1..=MAX_AUDIT_PAGE_LIMIT` for listing).
    pub limit: Option<usize>,
    /// Zero-based starting offset into the ordered audit log.
    pub offset: Option<usize>,
    /// Sort direction for listing (`Asc` oldest-first by default, or `Desc` newest-first).
    pub order: AuditSortOrder,
    /// Optional exact actor user UUID filter.
    pub actor_id: Option<Uuid>,
    /// Optional case-insensitive actor role filter (e.g. `"admin"`, `"approver"`).
    pub actor_role: Option<String>,
    /// Optional action prefix filter (e.g. `"policy."` or `"policy.version.approve"`).
    pub action: Option<String>,
    /// Optional case-insensitive resource kind filter (e.g. `"policy"`, `"run"`).
    pub resource_kind: Option<String>,
    /// Optional case-insensitive exact resource ID filter (e.g. `"pol-1"`, `"dbo.patients"`).
    pub resource_id: Option<String>,
    /// Optional inclusive lower bound on `occurred_at` (UTC timestamp).
    pub from: Option<Timestamp>,
    /// Optional inclusive upper bound on `occurred_at` (UTC timestamp).
    pub to: Option<Timestamp>,
    /// Optional operation status filter (`succeeded` or `failed`).
    pub status: Option<crate::models::AuditStatus>,
    /// Optional workspace UUID filter scoping audit entries to a single workspace.
    pub workspace_id: Option<Uuid>,
}

impl AuditListParams {
    /// Validate filter invariants (such as `from <= to`) and return a normalized copy with
    /// whitespace-only string filters collapsed to `None`.
    pub fn normalized(&self) -> Result<Self> {
        if let (Some(from), Some(to)) = (self.from, self.to)
            && from > to
        {
            return Err(ServerError::BadRequest(
                "`from` timestamp must be less than or equal to `to` timestamp".to_owned(),
            ));
        }
        let clean = |v: &Option<String>| {
            v.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        Ok(Self {
            limit: self.limit,
            offset: self.offset,
            order: self.order,
            actor_id: self.actor_id,
            actor_role: clean(&self.actor_role),
            action: clean(&self.action),
            resource_kind: clean(&self.resource_kind),
            resource_id: clean(&self.resource_id),
            from: self.from,
            to: self.to,
            status: self.status,
            workspace_id: self.workspace_id,
        })
    }
}

/// Bounded result returned by [`MetadataStore::list_audit_export`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditExportResult {
    /// Matching audit entries in canonical `seq` ascending order (capped at `max_rows`).
    pub entries: Vec<AuditEntry>,
    /// Total number of matching audit entries prior to capping at `max_rows`.
    pub total_matching: u64,
    /// Whether additional matching entries existed beyond `entries.len()`.
    pub truncated: bool,
}

/// Default number of runs returned by `GET /api/runs` when `limit` is omitted.
pub const DEFAULT_RUNS_PAGE_LIMIT: usize = 50;

/// Maximum number of runs returned by a single `GET /api/runs` page request.
pub const MAX_RUNS_PAGE_LIMIT: usize = 500;

/// Maximum Unicode scalar values retained per structured run log message.
pub const MAX_RUN_LOG_MESSAGE_CHARS: usize = 1_024;

/// Maximum Unicode scalar values retained per structured run log stage label.
pub const MAX_RUN_LOG_STAGE_CHARS: usize = 64;

/// Maximum number of log entries accepted in a single worker batch push.
pub const MAX_RUN_LOG_BATCH_ENTRIES: usize = 200;

/// Maximum total UTF-8 byte size of log fields accepted in a single worker batch push (64 KiB).
pub const MAX_RUN_LOG_BATCH_BYTES: usize = 64 * 1024;

/// Maximum number of log entries retained per run in the bounded ring buffer.
pub const MAX_RUN_LOGS_PER_RUN: usize = 5_000;

/// Maximum total byte footprint retained per run and streamed per download (1 MiB).
pub const MAX_RUN_LOG_BYTES_PER_RUN: usize = 1024 * 1024;

/// Default number of log entries returned by `GET /api/runs/{id}/logs` when `limit` is omitted.
pub const DEFAULT_RUN_LOGS_PAGE_LIMIT: usize = 200;

/// Maximum number of log entries returned by a single `GET /api/runs/{id}/logs` page request.
pub const MAX_RUN_LOGS_PAGE_LIMIT: usize = 500;

/// Retention window (in hours) for opt-in envelope-encrypted diagnostic run logs.
pub const DIAGNOSTIC_RUN_LOG_TTL_HOURS: i64 = 24;

/// Maximum Unicode scalar value length of an operator-supplied `diagnostic_reason`.
pub const MAX_DIAGNOSTIC_REASON_CHARS: usize = 500;

/// Filter and pagination parameters for [`MetadataStore::list_run_logs`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunLogListParams {
    /// Log tier to query (`redacted` default or `diagnostic`).
    pub mode: RunLogMode,
    /// Optional exact partition identifier filter.
    pub partition_id: Option<String>,
    /// Optional 1-based partition execution attempt filter.
    pub attempt: Option<u32>,
    /// Optional severity level filter.
    pub level: Option<RunLogLevel>,
    /// Optional case-insensitive substring search filter.
    pub q: Option<String>,
    /// Optional exclusive sequence cursor (returns entries with `seq > cursor`).
    pub cursor: Option<u64>,
    /// Maximum number of entries to return (clamped to `1..=MAX_RUN_LOGS_PAGE_LIMIT`).
    pub limit: Option<usize>,
}

/// Result returned by [`MetadataStore::list_run_logs_for_download`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunLogDownloadResult {
    /// Retained log entries in ascending sequence order.
    pub entries: Vec<RunLogEntry>,
    /// Whether the per-run ring buffer truncated older entries.
    pub truncated: bool,
    /// Whether diagnostic logging was enabled on the run.
    pub diagnostic_enabled: bool,
    /// Whether diagnostic logs have expired and been purged.
    pub diagnostic_expired: bool,
    /// Diagnostic expiration timestamp when `diagnostic_enabled` is `true`.
    pub diagnostic_expires_at: Option<Timestamp>,
}

/// Filter parameters for [`MetadataStore::list_pipelines_filtered`] and
/// [`MetadataStore::get_workspace_pipeline_health_summary`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PipelineListParams {
    /// Optional case-insensitive substring filter on pipeline name.
    pub q: Option<String>,
    /// Optional schedule status filter (`active`, `paused`, or `manual`).
    pub schedule_status: Option<PipelineScheduleStatus>,
    /// Optional workspace tag IDs filter (pipelines must have all specified tags).
    pub tag_ids: Vec<Uuid>,
    /// Optional sync health status filter (`failing`, `running`, `healthy`, `paused`, or `never_run`).
    pub health_status: Option<PipelineHealthStatus>,
    /// Optional source connection UUID filter.
    pub connection_id: Option<Uuid>,
    /// Optional destination sink UUID filter.
    pub sink_id: Option<Uuid>,
    /// Optional workspace UUID filter.
    pub workspace_id: Option<Uuid>,
}

/// Filter parameters for [`MetadataStore::get_usage_summary`] and
/// [`MetadataStore::list_usage_export`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UsageQueryParams {
    /// Optional inclusive UTC start timestamp (defaults to 30 days before `to`).
    pub from: Option<Timestamp>,
    /// Optional inclusive UTC end timestamp (defaults to now).
    pub to: Option<Timestamp>,
    /// Optional active pipeline UUID filter.
    pub pipeline_id: Option<Uuid>,
    /// Optional source connection UUID filter.
    pub connection_id: Option<Uuid>,
    /// Optional target sink UUID filter.
    pub sink_id: Option<Uuid>,
    /// Whether to include non-committed runs in addition to committed runs (defaults to `false`).
    pub include_non_committed: bool,
    /// Optional workspace UUID filter.
    pub workspace_id: Option<Uuid>,
}

/// Validated, normalized filter parameters for workspace usage queries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NormalizedUsageQueryParams {
    /// Inclusive UTC start timestamp.
    pub from: Timestamp,
    /// Inclusive UTC end timestamp.
    pub to: Timestamp,
    /// Optional active pipeline UUID filter.
    pub pipeline_id: Option<Uuid>,
    /// Optional source connection UUID filter.
    pub connection_id: Option<Uuid>,
    /// Optional target sink UUID filter.
    pub sink_id: Option<Uuid>,
    /// Whether non-committed runs are included.
    pub include_non_committed: bool,
    /// Optional workspace UUID filter.
    pub workspace_id: Option<Uuid>,
}

impl UsageQueryParams {
    /// Resolve default date bounds relative to `now` and reject inverted ranges (`from > to`).
    ///
    /// # Errors
    /// Returns [`ServerError::Validation`] if `from > to` or if timestamp arithmetic overflows.
    pub fn normalized(&self, now: Timestamp) -> Result<NormalizedUsageQueryParams> {
        let to = self.to.unwrap_or(now);
        let from = match self.from {
            Some(ts) => ts,
            None => to
                .checked_sub(SignedDuration::from_hours(DEFAULT_USAGE_RANGE_DAYS * 24))
                .map_err(|err| {
                    ServerError::Validation(format!("invalid usage report date range: {err}"))
                })?,
        };
        if from > to {
            return Err(ServerError::Validation(
                "`from` must be less than or equal to `to`".to_owned(),
            ));
        }
        Ok(NormalizedUsageQueryParams {
            from,
            to,
            pipeline_id: self.pipeline_id,
            connection_id: self.connection_id,
            sink_id: self.sink_id,
            include_non_committed: self.include_non_committed,
            workspace_id: self.workspace_id,
        })
    }
}

/// Query filters for [`MetadataStore::list_transform_preset_usage`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TransformPresetUsageParams {
    /// Whether to include detailed per-column `occurrences` entries for each preset (default: `true`).
    pub include_occurrences: Option<bool>,
    /// Optional transform preset UUID filter.
    pub preset_id: Option<Uuid>,
}

/// Filter and pagination parameters for [`MetadataStore::list_runs`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunListParams {
    /// Optional pipeline UUID filter.
    pub pipeline_id: Option<Uuid>,
    /// Optional run status filter.
    pub status: Option<RunStatus>,
    /// Optional case-insensitive substring filter on run UUID (an optional leading `run-` prefix is stripped).
    pub q: Option<String>,
    /// Maximum number of runs to return (clamped to `1..=MAX_RUNS_PAGE_LIMIT`).
    pub limit: Option<usize>,
    /// Zero-based starting offset into the `started_at DESC` run history.
    pub offset: Option<usize>,
    /// Whether to hydrate full [`RunPartition`] rows on each returned run (default: `true`).
    pub include_partitions: Option<bool>,
    /// Optional inclusive lower bound on `started_at` (UTC timestamp).
    pub from: Option<Timestamp>,
    /// Optional inclusive upper bound on `started_at` (UTC timestamp).
    pub to: Option<Timestamp>,
    /// Optional workspace UUID filter.
    pub workspace_id: Option<Uuid>,
}

impl RunListParams {
    /// Validate filter invariants (such as `from <= to`) and return a normalized copy.
    pub fn normalized(&self) -> Result<Self> {
        if let (Some(from), Some(to)) = (self.from, self.to)
            && from > to
        {
            return Err(ServerError::BadRequest(
                "`from` timestamp must be less than or equal to `to` timestamp".to_owned(),
            ));
        }
        Ok(self.clone())
    }
}

/// Default number of recent snapshots returned per connection by `GET /api/connections/overview`.
pub const DEFAULT_OVERVIEW_SNAPSHOT_LIMIT: usize = 20;

/// Maximum number of snapshots returned per connection by `GET /api/connections/overview`.
pub const MAX_OVERVIEW_SNAPSHOT_LIMIT: usize = 100;

/// Default number of recent discovery jobs returned per connection by `GET /api/connections/overview`.
pub const DEFAULT_OVERVIEW_DISCOVERY_JOB_LIMIT: usize = 5;

/// Maximum number of discovery jobs returned per connection by `GET /api/connections/overview`.
pub const MAX_OVERVIEW_DISCOVERY_JOB_LIMIT: usize = 100;

/// Per-connection slice limits for [`MetadataStore::list_connections_overview`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ConnectionsOverviewParams {
    /// Maximum number of newest snapshots to return per connection
    /// (defaults to [`DEFAULT_OVERVIEW_SNAPSHOT_LIMIT`], clamped to `1..=MAX_OVERVIEW_SNAPSHOT_LIMIT`).
    pub snapshot_limit: Option<usize>,
    /// Maximum number of newest discovery jobs to return per connection
    /// (defaults to [`DEFAULT_OVERVIEW_DISCOVERY_JOB_LIMIT`], clamped to `1..=MAX_OVERVIEW_DISCOVERY_JOB_LIMIT`).
    pub discovery_job_limit: Option<usize>,
    /// Optional workspace UUID filter.
    pub workspace_id: Option<Uuid>,
}

impl ConnectionsOverviewParams {
    /// Resolve the effective per-connection snapshot limit within `1..=MAX_OVERVIEW_SNAPSHOT_LIMIT`.
    #[must_use]
    pub fn resolved_snapshot_limit(self) -> usize {
        self.snapshot_limit
            .unwrap_or(DEFAULT_OVERVIEW_SNAPSHOT_LIMIT)
            .clamp(1, MAX_OVERVIEW_SNAPSHOT_LIMIT)
    }

    /// Resolve the effective per-connection discovery job limit within `1..=MAX_OVERVIEW_DISCOVERY_JOB_LIMIT`.
    #[must_use]
    pub fn resolved_discovery_job_limit(self) -> usize {
        self.discovery_job_limit
            .unwrap_or(DEFAULT_OVERVIEW_DISCOVERY_JOB_LIMIT)
            .clamp(1, MAX_OVERVIEW_DISCOVERY_JOB_LIMIT)
    }
}

/// Default number of schema changes returned by `GET /api/schema-changes` when `limit` is omitted.
pub const DEFAULT_SCHEMA_CHANGES_PAGE_LIMIT: usize = 100;

/// Maximum number of schema changes returned by a single `GET /api/schema-changes` page request.
pub const MAX_SCHEMA_CHANGES_PAGE_LIMIT: usize = 500;

/// Default number of classification suggestions returned by
/// `GET /api/snapshots/{id}/classifications` when `limit` is omitted.
pub const DEFAULT_CLASSIFICATIONS_PAGE_LIMIT: usize = 100;

/// Maximum number of classification suggestions returned by a single
/// `GET /api/snapshots/{id}/classifications` page request.
pub const MAX_CLASSIFICATIONS_PAGE_LIMIT: usize = 500;

/// Default number of recent runs returned by `GET /api/pipelines/{id}/sync-summary` when `limit` is omitted.
pub const DEFAULT_PIPELINE_SYNC_SUMMARY_LIMIT: usize = 8;

/// Number of recent run outcomes included per pipeline in `GET /api/pipelines/health-summary`.
pub const DEFAULT_PIPELINE_HEALTH_SPARKLINE_RUNS: usize = 8;

/// Maximum number of recent runs returned by `GET /api/pipelines/{id}/sync-summary`.
pub const MAX_PIPELINE_SYNC_SUMMARY_LIMIT: usize = 30;

/// Default number of entries returned by `GET /api/pipelines/{id}/timeline` when `limit` is omitted.
pub const DEFAULT_PIPELINE_TIMELINE_LIMIT: usize = 25;

/// Maximum number of entries returned by a single `GET /api/pipelines/{id}/timeline` page request.
pub const MAX_PIPELINE_TIMELINE_LIMIT: usize = 100;

/// Filter and pagination parameters for [`MetadataStore::get_pipeline_timeline`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PipelineTimelineParams {
    /// Optional set of categories to include (`None` or empty means all categories).
    pub event_types: Option<Vec<PipelineTimelineCategory>>,
    /// Optional inclusive UTC lower bound on `occurred_at`.
    pub from: Option<Timestamp>,
    /// Optional inclusive UTC upper bound on `occurred_at`.
    pub to: Option<Timestamp>,
    /// Maximum number of timeline items to return (clamped to `1..=MAX_PIPELINE_TIMELINE_LIMIT`).
    pub limit: Option<usize>,
    /// Zero-based pagination offset.
    pub offset: Option<usize>,
}

impl PipelineTimelineParams {
    /// Validate time-range bounds.
    pub fn normalized(&self) -> Result<Self> {
        if let (Some(from), Some(to)) = (self.from, self.to)
            && from > to
        {
            return Err(ServerError::Validation(
                "`from` timestamp must be less than or equal to `to`".to_owned(),
            ));
        }
        Ok(self.clone())
    }
}

/// Filter and pagination parameters for [`MetadataStore::list_schema_changes`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SchemaChangeListParams {
    /// Optional source connection UUID filter.
    pub connection_id: Option<Uuid>,
    /// Optional snapshot UUID filter.
    pub snapshot_id: Option<Uuid>,
    /// Optional resolution status filter (`unresolved`, `acknowledged`, or `resolved`).
    pub status: Option<SchemaChangeStatus>,
    /// Optional severity filter (`breaking` or `non_breaking`).
    pub severity: Option<SchemaChangeSeverity>,
    /// Maximum number of schema changes to return (clamped to `1..=MAX_SCHEMA_CHANGES_PAGE_LIMIT`).
    pub limit: Option<usize>,
    /// Zero-based starting offset into the canonical schema-change ordering.
    pub offset: Option<usize>,
}

/// Filter parameters for [`MetadataStore::get_schema_changes_summary`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SchemaChangesSummaryParams {
    /// Optional source connection UUID filter (`None` aggregates across all connections).
    pub connection_id: Option<Uuid>,
}

/// Filter and pagination parameters for [`MetadataStore::list_classifications`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClassificationListParams {
    /// Optional suggestion review status filter (`pending`, `accepted`, `rejected`, or `overridden`).
    pub status: Option<SuggestionStatus>,
    /// Optional exact schema-qualified table filter (`schema.table`).
    pub table_ref: Option<String>,
    /// Optional effective sensitivity label filter (`approved_classification.label ?? suggested_label`).
    pub label: Option<ClassificationLabel>,
    /// Optional minimum confidence percentage (`0..=100`, matched against `round(score * 100)`).
    pub min_score: Option<u32>,
    /// Optional case-insensitive substring filter matched against `table_ref.column_name`.
    pub search: Option<String>,
    /// Maximum number of suggestions to return (clamped to `1..=MAX_CLASSIFICATIONS_PAGE_LIMIT`).
    pub limit: Option<usize>,
    /// Zero-based starting offset into the canonical suggestion ordering.
    pub offset: Option<usize>,
}

/// Parameters for creating a local user account in [`MetadataStore`].
#[derive(Debug, Clone)]
pub struct NewUser {
    /// Unique login username.
    pub username: String,
    /// Human-readable display name.
    pub display_name: String,
    /// PHC-format Argon2id password hash.
    pub password_hash: String,
    /// Assigned RBAC roles.
    pub roles: Vec<Role>,
}

/// Internal result of creating or resending a user invitation, carrying the one-time raw token
/// inside a zeroizing redacted wrapper.
#[derive(Debug)]
pub struct CreatedUserInvitation {
    /// Persisted invitation metadata (never contains raw token material).
    pub invitation: UserInvitation,
    /// One-time raw invitation token (`unbak_inv_<id>.<secret>`), shown only on create/resend.
    pub raw_token: ZeroizingSecret,
}

/// Internal result of creating a self-service password reset token for a matching active user.
#[derive(Debug)]
pub struct CreatedPasswordReset {
    /// Reset request UUID.
    pub reset_id: Uuid,
    /// Recipient email address on file for the matched user.
    pub email: String,
    /// Login username of the matched user.
    pub username: String,
    /// Display name of the matched user.
    pub display_name: String,
    /// One-time raw password reset token (`unbak_rst_<id>.<secret>`).
    pub raw_token: ZeroizingSecret,
}

/// Persistence contract for the unbak control plane (ADR 0003, ADR 0008, ADR 0010).
///
/// Implemented by [`crate::store_memory::InMemoryStore`] for fast offline tests and local dev,
/// with the PostgreSQL schema defined in `migrations/`.
#[async_trait]
pub trait MetadataStore: Send + Sync {
    /// Return the server's configured allowed local backup directory prefix, if any.
    ///
    /// Used strictly for lexical validation of absolute `mssql-bak` paths; the control plane
    /// never performs filesystem I/O against backup locations.
    fn allowed_backup_dir(&self) -> Option<&Path> {
        None
    }

    /// Create a local user with Argon2id password hash and RBAC roles.
    async fn create_user(&self, user: NewUser) -> Result<UserProfile>;

    /// Resolve or provision an OIDC user by `(issuer, subject)` and synchronize their RBAC roles.
    async fn upsert_oidc_user(&self, input: OidcUserUpsert) -> Result<UserProfile>;

    /// Mark an existing user account as a dedicated non-human service account (e.g. `unbak-worker`)
    /// so it may continue authenticating via local credentials when `UNBAK_OIDC_REQUIRE_SSO_AUTH` is enabled.
    async fn mark_service_account(&self, user_id: Uuid) -> Result<()>;

    /// Returns `true` when `username` matches an active dedicated service account.
    async fn is_service_account_username(&self, username: &str) -> Result<bool>;

    /// Verify username + password via Argon2id and return the authenticated user's profile.
    async fn authenticate_password(
        &self,
        username: &str,
        password: ZeroizingSecret,
    ) -> Result<UserProfile>;

    /// Look up the user and token metadata associated with a SHA-256 hashed bearer token.
    ///
    /// For interactive user sessions (`personal_token_id.is_none() && oauth_application_id.is_none()`):
    /// - When `inactivity_timeout_secs > 0`, rejects sessions whose idle elapsed time since
    ///   `last_seen_at` has reached or exceeded `inactivity_timeout_secs`.
    /// - When `touch_activity` is `true`, updates `last_seen_at` using a throttled window so active
    ///   sessions do not expire mid-throttle; when `false` (e.g. passive WebSocket rechecks), does
    ///   not extend `last_seen_at`.
    async fn authenticate_token(
        &self,
        token_hash: &[u8; 32],
        inactivity_timeout_secs: u64,
        touch_activity: bool,
    ) -> Result<AuthenticatedToken>;

    /// Resolve workspace membership and workspace-scoped effective RBAC permissions for an
    /// authenticated caller.
    ///
    /// When `requested_workspace` is `Some`, resolves the target workspace by UUID or slug and
    /// verifies that the caller holds active membership (directly, via group binding, or as a
    /// platform administrator), returning a uniform [`ServerError::Forbidden`] if unauthorized or
    /// nonexistent so callers cannot probe foreign workspace identifiers.
    async fn resolve_workspace_context(
        &self,
        caller: &AuthUser,
        requested_workspace: Option<&str>,
    ) -> Result<AuthUser>;

    /// List workspaces accessible to `actor` (platform admins see all workspaces; other users see
    /// only active workspaces where they hold direct or group-inherited membership).
    async fn list_workspaces(
        &self,
        actor: &AuthUser,
        include_archived: bool,
    ) -> Result<Vec<WorkspaceSummary>>;

    /// Fetch workspace details including direct member and group role bindings.
    async fn get_workspace(&self, actor: &AuthUser, workspace_id: Uuid) -> Result<WorkspaceDetail>;

    /// Create a new workspace (platform administrator only).
    async fn create_workspace(
        &self,
        actor: &AuthUser,
        req: CreateWorkspaceRequest,
    ) -> Result<Workspace>;

    /// Update workspace metadata or lifecycle status (platform administrator only).
    async fn update_workspace(
        &self,
        actor: &AuthUser,
        workspace_id: Uuid,
        req: UpdateWorkspaceRequest,
    ) -> Result<Workspace>;

    /// Set direct role bindings for a user inside a workspace (platform administrator only).
    async fn set_workspace_member_roles(
        &self,
        actor: &AuthUser,
        workspace_id: Uuid,
        user_id: Uuid,
        req: SetWorkspaceMemberRolesRequest,
    ) -> Result<WorkspaceDetail>;

    /// Remove direct role bindings for a user inside a workspace (platform administrator only).
    async fn remove_workspace_member(
        &self,
        actor: &AuthUser,
        workspace_id: Uuid,
        user_id: Uuid,
    ) -> Result<RemoveWorkspaceBindingResponse>;

    /// Set role bindings for a user group inside a workspace (platform administrator only).
    async fn set_workspace_group_roles(
        &self,
        actor: &AuthUser,
        workspace_id: Uuid,
        group_id: Uuid,
        req: SetWorkspaceGroupRolesRequest,
    ) -> Result<WorkspaceDetail>;

    /// Remove role bindings for a user group inside a workspace (platform administrator only).
    async fn remove_workspace_group(
        &self,
        actor: &AuthUser,
        workspace_id: Uuid,
        group_id: Uuid,
    ) -> Result<RemoveWorkspaceBindingResponse>;

    /// List all registered source connections.
    async fn list_connections(&self) -> Result<Vec<Connection>>;

    /// List all registered source connections paired with bounded slices of their recent snapshots and discovery jobs.
    async fn list_connections_overview(
        &self,
        params: ConnectionsOverviewParams,
    ) -> Result<Vec<ConnectionOverview>>;

    /// Return lightweight O(1) governance readiness booleans scoped to `workspace_id`.
    async fn governance_readiness(&self, workspace_id: Uuid) -> Result<GovernanceReadiness>;

    /// Fetch a single source connection by ID.
    async fn get_connection(&self, connection_id: Uuid) -> Result<Connection>;

    /// Create a new source connection and append an audit entry.
    async fn create_connection(
        &self,
        actor: &AuthUser,
        req: CreateConnectionRequest,
    ) -> Result<Connection>;

    /// Update an existing source connection and append an audit entry.
    async fn update_connection(
        &self,
        actor: &AuthUser,
        connection_id: Uuid,
        req: UpdateConnectionRequest,
    ) -> Result<Connection>;

    /// Delete an unused source connection and append an audit entry.
    ///
    /// Returns [`ServerError::Conflict`] if referenced by snapshots or pipelines.
    async fn delete_connection(
        &self,
        actor: &AuthUser,
        connection_id: Uuid,
    ) -> Result<DeleteConnectionResponse>;

    /// List all registered sinks.
    async fn list_sinks(&self) -> Result<Vec<SinkRecord>>;

    /// Fetch a single target sink by ID.
    async fn get_sink(&self, sink_id: Uuid) -> Result<SinkRecord>;

    /// Create a new sink and append an audit entry.
    async fn create_sink(&self, actor: &AuthUser, req: CreateSinkRequest) -> Result<SinkRecord>;

    /// Update an existing target sink and append an audit entry.
    async fn update_sink(
        &self,
        actor: &AuthUser,
        sink_id: Uuid,
        req: UpdateSinkRequest,
    ) -> Result<SinkRecord>;

    /// Delete an unused target sink and append an audit entry.
    ///
    /// Returns [`ServerError::Conflict`] if referenced by pipelines.
    async fn delete_sink(&self, actor: &AuthUser, sink_id: Uuid) -> Result<DeleteSinkResponse>;

    /// List deduplicated `(policy_id, policy_version)` table-name projections for all pipelines
    /// targeting `sink_id` within `workspace_id`.
    ///
    /// Returns [`ServerError::NotFound`] if `sink_id` does not exist in `workspace_id`.
    async fn list_sink_policy_tables(
        &self,
        workspace_id: Uuid,
        sink_id: Uuid,
    ) -> Result<Vec<SinkPolicyTablesEntry>>;

    /// Idempotently seed the built-in synthetic healthcare sample dataset (source connection,
    /// target sink, snapshot, 4 catalog tables, and 5 masked classification suggestions) and
    /// append a tamper-evident audit entry when newly seeded.
    ///
    /// Pass `actor: None` when seeding at server startup via `--seed-sample-dataset`.
    async fn seed_sample_dataset(
        &self,
        actor: Option<&AuthUser>,
    ) -> Result<SeedSampleDatasetResponse>;

    /// Remove synthetic sample records tagged with `is_sample = true` without modifying any
    /// user-created connections, sinks, snapshots, policies, or pipelines, and append an audit
    /// entry.
    ///
    /// When `cascade` is `false`, returns `409 Conflict` if any policy or pipeline references a
    /// sample connection or sample sink. When `cascade` is `true`, blocks with `409 Conflict` if
    /// any dependent pipeline or policy version has an active run, and otherwise atomically
    /// deletes dependent sample-bound pipelines, policies (with versions and approvals), and
    /// sample snapshots, connections, and sinks.
    async fn delete_sample_dataset(
        &self,
        actor: &AuthUser,
        cascade: bool,
    ) -> Result<DeleteSampleDatasetResponse>;

    /// Return the server's currently active external KEK identifier (ADR 0008; never key bytes).
    async fn active_kek_id(&self) -> Result<String>;

    /// Return non-sensitive configuration and health status for supported external secret backends.
    async fn external_secret_backend_statuses(
        &self,
    ) -> Result<Vec<crate::models::ExternalBackendHealth>>;

    /// Validate an external secret reference's syntax and read access without exposing plaintext.
    async fn validate_external_secret_ref(
        &self,
        req: crate::models::ValidateExternalSecretRefRequest,
    ) -> Result<crate::models::ValidateExternalSecretRefResponse>;

    /// List envelope-encrypted secret references (never returns plaintext).
    async fn list_secrets(&self) -> Result<Vec<SecretRef>>;

    /// List envelope-encrypted secret references permitted for connection/sink credentials
    /// (never returns plaintext).
    async fn list_credential_secrets(&self) -> Result<Vec<SecretRef>>;

    /// Fetch metadata for a single envelope-encrypted secret by ID without computing
    /// `used_by` references (never returns plaintext).
    async fn get_secret_metadata(&self, secret_id: Uuid) -> Result<Option<SecretRef>>;

    /// Fetch a single envelope-encrypted secret reference by ID including `used_by` references
    /// (never returns plaintext).
    async fn get_secret(&self, secret_id: Uuid) -> Result<SecretRef>;

    /// Register or generate an envelope-encrypted secret (ADR 0008) and append an audit entry.
    async fn create_secret(&self, actor: &AuthUser, req: CreateSecretRequest) -> Result<SecretRef>;

    /// Update an envelope-encrypted secret's logical name, KEK, or credential material in place
    /// (ADR 0008) and append a signed `key.update` audit entry.
    async fn update_secret(
        &self,
        actor: &AuthUser,
        secret_id: Uuid,
        req: UpdateSecretRequest,
    ) -> Result<SecretRef>;

    /// Delete an unreferenced secret and append a signed `key.delete` audit entry.
    ///
    /// Returns [`ServerError::Conflict`] listing blocking resources if referenced by any
    /// connection, sink, notification channel, policy version, active probe job, or
    /// classification suggestion sample.
    async fn delete_secret(
        &self,
        actor: &AuthUser,
        secret_id: Uuid,
    ) -> Result<DeleteSecretResponse>;

    /// Rotate an envelope-encrypted secret's KEK/version and append an audit entry.
    async fn rotate_secret(
        &self,
        actor: &AuthUser,
        secret_id: Uuid,
        req: RotateSecretRequest,
    ) -> Result<SecretRef>;

    /// List snapshots discovered for a connection owned by `workspace_id`.
    async fn list_snapshots(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
    ) -> Result<Vec<SourceSnapshot>>;

    /// Enqueue an asynchronous snapshot discovery job for `connection_id` and append an audit entry.
    async fn enqueue_discovery_job(
        &self,
        actor: &AuthUser,
        connection_id: Uuid,
    ) -> Result<DiscoveryJob>;

    /// List snapshot discovery jobs for `connection_id` owned by `workspace_id`, ordered newest-first.
    async fn list_discovery_jobs(
        &self,
        workspace_id: Uuid,
        connection_id: Uuid,
    ) -> Result<Vec<DiscoveryJob>>;

    /// Cancel an active (`pending` or `leased`) snapshot discovery job for `connection_id` and
    /// append an audit entry.
    async fn cancel_discovery_job(
        &self,
        actor: &AuthUser,
        connection_id: Uuid,
        job_id: Uuid,
    ) -> Result<DiscoveryJob>;

    /// Reap unleased `pending` discovery jobs older than the pending TTL at `now`, transitioning
    /// them to `failed` with a timeout diagnostic and returning all reaped jobs.
    async fn reap_expired_pending_discovery_jobs(
        &self,
        now: Timestamp,
    ) -> Result<Vec<DiscoveryJob>>;

    /// Reap active runs that exceeded their pipeline's `run_timeout_secs` and leased partitions
    /// that exceeded their pipeline's `partition_timeout_secs` at `now`.
    async fn reap_timed_out_executions(
        &self,
        now: Timestamp,
    ) -> Result<Vec<TimeoutWatchdogOutcome>>;

    /// Purge encrypted diagnostic run log buffers whose 24-hour TTL has elapsed at `now`
    /// (or whose parent run no longer exists / does not have diagnostic logging enabled).
    /// Returns the number of run buffers purged.
    async fn purge_expired_diagnostic_run_logs(&self, now: Timestamp) -> Result<usize>;

    /// Passively record an authenticated worker poll or heartbeat at `now`, returning a
    /// [`WorkerFleetTransition`] only when the worker joined or recovered from `stale`/`offline`.
    async fn record_worker_activity(
        &self,
        worker_id: &str,
        activity_kind: WorkerActivityKind,
        active_job_id: Option<String>,
        now: Timestamp,
    ) -> Result<Option<WorkerFleetTransition>> {
        self.record_worker_activity_with_telemetry(
            worker_id,
            activity_kind,
            active_job_id,
            WorkerMemoryTelemetry::default(),
            now,
        )
        .await
    }

    /// Passively record an authenticated worker poll or heartbeat along with optional worker
    /// memory telemetry at `now`, returning a [`WorkerFleetTransition`] only when the worker
    /// joined or recovered from `stale`/`offline`.
    async fn record_worker_activity_with_telemetry(
        &self,
        worker_id: &str,
        activity_kind: WorkerActivityKind,
        active_job_id: Option<String>,
        memory_telemetry: WorkerMemoryTelemetry,
        now: Timestamp,
    ) -> Result<Option<WorkerFleetTransition>>;

    /// Passively record an authenticated worker poll or heartbeat along with optional worker
    /// memory telemetry and optional reported zone at `now`.
    ///
    /// `reported_zone` uses `None` when the endpoint does not carry a zone field (preserving the
    /// worker's previously reported zone), `Some(None)` when the worker explicitly polled as an
    /// unzoned default worker, and `Some(Some(zone))` when the worker advertised a named zone.
    async fn record_worker_activity_with_telemetry_and_zone(
        &self,
        worker_id: &str,
        activity_kind: WorkerActivityKind,
        active_job_id: Option<String>,
        memory_telemetry: WorkerMemoryTelemetry,
        reported_zone: Option<Option<String>>,
        now: Timestamp,
    ) -> Result<Option<WorkerFleetTransition>> {
        let _ = reported_zone;
        self.record_worker_activity_with_telemetry(
            worker_id,
            activity_kind,
            active_job_id,
            memory_telemetry,
            now,
        )
        .await
    }

    /// Compute the aggregate worker fleet health summary at `now`.
    async fn worker_fleet_summary(&self, now: Timestamp) -> Result<WorkerFleetSummary>;

    /// Return all tracked non-evicted workers with computed health state and uptime at `now`.
    async fn list_workers(&self, now: Timestamp) -> Result<Vec<WorkerStatus>>;

    /// Reconcile worker health transitions (`online` -> `stale` -> `offline`) and evict expired
    /// offline workers at `now`, returning each state transition once.
    async fn reconcile_worker_fleet(&self, now: Timestamp) -> Result<Vec<WorkerFleetTransition>>;

    /// Atomically lease the next pending or expired-lease discovery job for a worker.
    async fn lease_next_discovery_job(
        &self,
        req: LeaseDiscoveryJobRequest,
        now: Timestamp,
    ) -> Result<Option<LeasedDiscoveryJob>>;

    /// Renew an active discovery job lease owned by a worker.
    async fn heartbeat_discovery_job(
        &self,
        job_id: Uuid,
        req: HeartbeatDiscoveryJobRequest,
        now: Timestamp,
    ) -> Result<DiscoveryJob>;

    /// Complete a leased discovery job by registering its snapshot, catalog tables, and masked
    /// classification suggestions, and appending an audit entry.
    async fn complete_discovery_job(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: CompleteDiscoveryJobRequest,
    ) -> Result<CompleteDiscoveryJobResponse>;

    /// Mark a leased discovery job failed with a sanitized error message and append an audit entry.
    async fn fail_discovery_job(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: FailDiscoveryJobRequest,
    ) -> Result<DiscoveryJob>;

    /// Enqueue a worker-dispatched connection or sink probe job.
    async fn enqueue_probe_job(
        &self,
        actor: &AuthUser,
        target: ProbeJobTargetSpec,
        initial_steps: Vec<ProbeStepResult>,
    ) -> Result<ProbeJob>;

    /// Fetch the current state of a worker-dispatched probe job owned by `workspace_id`.
    async fn get_probe_job(&self, workspace_id: Uuid, job_id: Uuid) -> Result<ProbeJob>;

    /// Atomically lease the next pending or expired-lease probe job for a worker, attaching only
    /// the KEK-wrapped secret payload (never plaintext; ADR 0008).
    async fn lease_next_probe_job(
        &self,
        req: LeaseProbeJobRequest,
        now: Timestamp,
    ) -> Result<Option<LeasedProbeJob>>;

    /// Record intermediate step progress reported by the worker owning a leased probe job.
    async fn report_probe_progress(
        &self,
        job_id: Uuid,
        req: ReportProbeProgressRequest,
        now: Timestamp,
    ) -> Result<ProbeJob>;

    /// Complete a leased probe job with the worker's verified step outcomes.
    async fn complete_probe_job(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: CompleteProbeJobRequest,
    ) -> Result<ProbeJob>;

    /// Mark a leased probe job failed with a sanitized error diagnostic and optional steps.
    async fn fail_probe_job(
        &self,
        actor: &AuthUser,
        job_id: Uuid,
        req: FailProbeJobRequest,
    ) -> Result<ProbeJob>;

    /// Fetch the catalog (tables, columns, FKs, classifications, docs) for a snapshot owned by `workspace_id`.
    async fn get_catalog(&self, workspace_id: Uuid, snapshot_id: Uuid) -> Result<CatalogResponse>;

    /// List persisted schema drift records in `workspace_id` matching the optional filters.
    async fn list_schema_changes(
        &self,
        workspace_id: Uuid,
        params: SchemaChangeListParams,
    ) -> Result<Vec<SchemaChange>>;

    /// Return lightweight unresolved schema drift counts in `workspace_id` matching the optional filters.
    async fn get_schema_changes_summary(
        &self,
        workspace_id: Uuid,
        params: SchemaChangesSummaryParams,
    ) -> Result<SchemaChangesSummary>;

    /// Update the resolution status (`acknowledged` or `resolved`) of a persisted schema change
    /// and record an ML-DSA-65 signed audit entry.
    async fn resolve_schema_change(
        &self,
        actor: &AuthUser,
        change_id: Uuid,
        req: ResolveSchemaChangeRequest,
    ) -> Result<SchemaChange>;

    /// Compute authoritative read-only preview rows (resolved classification, recommended default
    /// action, lower-env forbidden actions, and existing base policy rule) for applying selected
    /// schema drift changes to a target policy draft without mutating any state or audit logs.
    async fn preview_schema_changes_for_draft(
        &self,
        workspace_id: Uuid,
        req: PreviewSchemaChangesForDraftRequest,
    ) -> Result<PreviewSchemaChangesForDraftResponse>;

    /// Clone the latest approved policy definition for `req.policy_id`, apply the selected schema
    /// drift changes (with safe classification-recommended defaults or explicit exclusion and
    /// optional steward overrides), persist a new `Draft` policy version, and record a linked
    /// ML-DSA-65 signed audit entry.
    async fn apply_schema_changes_to_draft(
        &self,
        actor: &AuthUser,
        req: ApplySchemaChangesToDraftRequest,
    ) -> Result<ApplySchemaChangesToDraftResponse>;

    /// Upsert a data-dictionary entry and append an audit entry.
    async fn upsert_doc(&self, actor: &AuthUser, req: UpsertDocRequest) -> Result<DocEntry>;

    /// List paginated, server-filtered classification suggestions for a snapshot owned by `workspace_id`.
    ///
    /// When `include_masked_samples` is `false` (for example for `Viewer` callers),
    /// `masked_samples` is always returned empty.
    async fn list_classifications(
        &self,
        workspace_id: Uuid,
        snapshot_id: Uuid,
        include_masked_samples: bool,
        params: ClassificationListParams,
    ) -> Result<ClassificationListResponse>;

    /// Review (accept, reject, or override) a classification suggestion and append an audit entry.
    async fn review_classification(
        &self,
        actor: &AuthUser,
        suggestion_id: Uuid,
        req: ReviewClassificationRequest,
    ) -> Result<ClassificationRecord>;

    /// Unmask sample values for an `Approver`, recording both `sample_access` and `audit_log`.
    async fn unmask_sample(
        &self,
        actor: &AuthUser,
        suggestion_id: Uuid,
        req: UnmaskSampleRequest,
    ) -> Result<UnmaskSampleResponse>;

    /// Resolve typed navigation context (`connection_id` and `snapshot_id`) for a classification
    /// suggestion or sample handle without returning any raw sample values.
    async fn get_suggestion_route_context(
        &self,
        _suggestion_id: Uuid,
    ) -> Result<Option<crate::events::RealtimeEventRouteContext>> {
        Ok(None)
    }

    /// List read-only built-in classification rule packs (`hipaa-18`, `secrets`) alongside
    /// persisted custom rule packs.
    async fn list_classification_rule_packs(&self) -> Result<Vec<ClassificationRulePackRecord>>;

    /// Validate and persist a new custom classification rule pack and append an audit entry.
    async fn create_classification_rule_pack(
        &self,
        actor: &AuthUser,
        req: CreateClassificationRulePackRequest,
    ) -> Result<ClassificationRulePackRecord>;

    /// Validate and update an existing custom classification rule pack and append an audit entry.
    async fn update_classification_rule_pack(
        &self,
        actor: &AuthUser,
        pack_id: Uuid,
        req: UpdateClassificationRulePackRequest,
    ) -> Result<ClassificationRulePackRecord>;

    /// Delete an existing custom classification rule pack and append an audit entry.
    async fn delete_classification_rule_pack(
        &self,
        actor: &AuthUser,
        pack_id: Uuid,
    ) -> Result<DeleteClassificationRulePackResponse>;

    /// List read-only built-in transform presets alongside persisted custom workspace presets.
    async fn list_transform_presets(&self) -> Result<Vec<TransformPresetRecord>>;

    /// Validate and persist a new custom workspace transform preset and append an audit entry.
    async fn create_transform_preset(
        &self,
        actor: &AuthUser,
        req: CreateTransformPresetRequest,
    ) -> Result<TransformPresetRecord>;

    /// Validate and update an existing custom workspace transform preset and append an audit entry.
    async fn update_transform_preset(
        &self,
        actor: &AuthUser,
        preset_id: Uuid,
        req: UpdateTransformPresetRequest,
    ) -> Result<TransformPresetRecord>;

    /// Delete an existing custom workspace transform preset and append an audit entry.
    async fn delete_transform_preset(
        &self,
        actor: &AuthUser,
        preset_id: Uuid,
    ) -> Result<DeleteTransformPresetResponse>;

    /// Compute baseline and override occurrence counts across active policies' latest versions
    /// within the given workspace.
    async fn list_transform_preset_usage(
        &self,
        workspace_id: Uuid,
        params: TransformPresetUsageParams,
    ) -> Result<Vec<TransformPresetUsage>>;

    /// Propagate a transform preset's configuration into draft versions for selected policies.
    async fn propagate_transform_preset(
        &self,
        actor: &AuthUser,
        preset_id: Uuid,
        req: PropagateTransformPresetRequest,
    ) -> Result<PropagateTransformPresetResponse>;

    /// Export custom workspace transform presets as a portable JSON bundle (no raw key material).
    async fn export_transform_presets(
        &self,
        workspace_id: Uuid,
        ids: Option<Vec<Uuid>>,
    ) -> Result<TransformPresetExportBundle>;

    /// Validate and import custom transform presets from a JSON bundle with conflict handling.
    async fn import_transform_presets(
        &self,
        actor: &AuthUser,
        req: ImportTransformPresetsRequest,
    ) -> Result<ImportTransformPresetsResponse>;

    /// List governance policies (active only by default; include archived when `include_archived` is `true`).
    async fn list_policies(&self, include_archived: bool) -> Result<Vec<Policy>>;

    /// Fetch a single governance policy by ID.
    async fn get_policy(&self, policy_id: Uuid) -> Result<Policy>;

    /// Create a policy header and append an audit entry.
    async fn create_policy(&self, actor: &AuthUser, req: CreatePolicyRequest) -> Result<Policy>;

    /// Update metadata (and bindings if `latest_version == 0` and unbound) on an active policy.
    async fn update_policy(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        req: UpdatePolicyRequest,
    ) -> Result<Policy>;

    /// Atomically clone a policy header and optionally copy rules as a fresh `v1` draft.
    async fn clone_policy(
        &self,
        actor: &AuthUser,
        source_policy_id: Uuid,
        req: ClonePolicyRequest,
    ) -> Result<Policy>;

    /// Soft-archive an unbound policy with no active runs.
    async fn archive_policy(&self, actor: &AuthUser, policy_id: Uuid) -> Result<Policy>;

    /// Restore a soft-archived policy if its name does not collide with an active policy.
    async fn restore_policy(&self, actor: &AuthUser, policy_id: Uuid) -> Result<Policy>;

    /// Return parent-child inheritance status, pending parent deltas, and per-column origins.
    async fn get_policy_inheritance(
        &self,
        workspace_id: Uuid,
        policy_id: Uuid,
    ) -> Result<crate::models::PolicyInheritanceStatusResponse>;

    /// Stage a new child draft `PolicyVersion` synced against the parent's latest (or requested) approved version.
    async fn sync_policy_with_parent(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        req: crate::models::SyncPolicyWithParentRequest,
    ) -> Result<crate::models::SyncPolicyWithParentResponse>;

    /// Detach a linked child policy into a standalone policy while keeping its resolved rules and history.
    async fn detach_policy(&self, actor: &AuthUser, policy_id: Uuid) -> Result<Policy>;

    /// List versions of a policy sorted by version descending, optionally filtered by lifecycle state.
    ///
    /// When `include_definition` is `false`, `definition` is omitted without cloning rule trees.
    async fn list_policy_versions(
        &self,
        workspace_id: Uuid,
        policy_id: Uuid,
        state: Option<PolicyVersionState>,
        include_definition: bool,
    ) -> Result<Vec<PolicyVersionSummary>>;

    /// Create a new draft policy version and append an audit entry.
    async fn create_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        req: CreatePolicyVersionRequest,
    ) -> Result<PolicyVersion>;

    /// Submit a draft policy version for four-eyes review and append an audit entry.
    async fn submit_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
    ) -> Result<PolicyVersion>;

    /// Approve a submitted policy version, enforcing four-eyes (`author_id != approver_id`) and
    /// lower-env governance rules, and append an audit entry.
    async fn approve_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
        req: ApprovalDecisionRequest,
    ) -> Result<PolicyDecisionResponse>;

    /// Reject a submitted policy version and append an audit entry.
    async fn reject_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
        req: ApprovalDecisionRequest,
    ) -> Result<PolicyDecisionResponse>;

    /// Export a policy and its latest approved (or requested) version.
    async fn export_policy(
        &self,
        workspace_id: Uuid,
        policy_id: Uuid,
        version: Option<u32>,
    ) -> Result<PolicyExport>;

    /// List aggregated approval queue entries for policies with versions in the given workspace.
    ///
    /// By default returns policies whose latest version is `in_review`, plus any policy in
    /// `include_policy_ids` and any entry matching `version_id`. When `show_all` is `true`,
    /// includes every non-archived policy with at least one version.
    ///
    /// When `include_definitions` is `false`, `current.version.definition` and
    /// `previous.version.definition` are `None` (avoiding deep clones of rule trees) and
    /// `table_count` is populated. Optional `offset` and `limit` slice the deterministically
    /// ordered queue before assembling export payloads.
    #[expect(clippy::too_many_arguments)]
    async fn list_approval_queue(
        &self,
        workspace_id: Uuid,
        show_all: bool,
        include_policy_ids: &[Uuid],
        version_id: Option<Uuid>,
        include_definitions: bool,
        limit: Option<usize>,
        offset: Option<usize>,
    ) -> Result<Vec<ApprovalQueueEntry>>;

    /// Load catalog column metadata, reviewed classifications, and cached samples (masked by
    /// default; audited unmasked only when `req.use_unmasked` is `true`) for a stateless column
    /// preview request.
    ///
    /// Enforces defense-in-depth RBAC (`samples:view_masked`, `policies:author | policies:approve`,
    /// and `samples:unmask` when `req.use_unmasked` is `true`), validates request structure/bounds
    /// and snapshot connection ownership prior to any sample access or audit write, and records a
    /// `sample.preview_unmasked` hash-chained audit entry (metadata only — never sample values)
    /// when `req.use_unmasked` is `true`.
    async fn load_policy_preview_context(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        req: &crate::models::PolicyPreviewRequest,
    ) -> Result<crate::preview::PolicyPreviewContext>;

    /// Load policy definition, catalog table metadata, approved classifications, and
    /// non-rejected classification suggestion metadata for computing a policy's Privacy Hub
    /// summary off the store read lock.
    ///
    /// Never accesses or returns raw or unmasked sample values.
    async fn load_policy_privacy_summary_context(
        &self,
        workspace_id: Uuid,
        policy_id: Uuid,
        req: &crate::models::PolicyPrivacySummaryRequest,
    ) -> Result<crate::privacy::PolicyPrivacySummaryContext>;

    /// Load policy definition, catalog table metadata, and optional latest completed run
    /// manifest statistics for computing a policy's subset volume estimate off the store read lock.
    ///
    /// Never mutates policy versions and never accesses raw or unmasked cell values.
    async fn load_policy_subset_estimate_context(
        &self,
        workspace_id: Uuid,
        policy_id: Uuid,
        req: &crate::models::PolicySubsetEstimateRequest,
    ) -> Result<crate::subset_estimate::PolicySubsetEstimateContext>;

    /// List all workspace-managed pipeline tags sorted deterministically by name.
    async fn list_pipeline_tags(&self) -> Result<Vec<PipelineTag>>;

    /// Create a workspace-managed pipeline tag and append an audit entry.
    async fn create_pipeline_tag(
        &self,
        actor: &AuthUser,
        req: CreatePipelineTagRequest,
    ) -> Result<PipelineTag>;

    /// Update a workspace-managed pipeline tag, propagating changes to all assigned pipelines, and append an audit entry.
    async fn update_pipeline_tag(
        &self,
        actor: &AuthUser,
        tag_id: Uuid,
        req: UpdatePipelineTagRequest,
    ) -> Result<PipelineTag>;

    /// Delete a workspace-managed pipeline tag, removing it from all assigned pipelines, and append an audit entry.
    async fn delete_pipeline_tag(
        &self,
        actor: &AuthUser,
        tag_id: Uuid,
    ) -> Result<DeletePipelineTagResponse>;

    /// List all pipelines.
    async fn list_pipelines(&self) -> Result<Vec<Pipeline>>;

    /// Fetch a single pipeline by ID.
    async fn get_pipeline(&self, pipeline_id: Uuid) -> Result<Pipeline>;

    /// List pipelines filtered by optional name substring, schedule status, tags, health status,
    /// source connection, and destination sink.
    async fn list_pipelines_filtered(&self, params: PipelineListParams) -> Result<Vec<Pipeline>>;

    /// Compute workspace-wide pipeline health status counts and chronological 8-run sparklines
    /// across all pipelines matching `params` in a single pass.
    async fn get_workspace_pipeline_health_summary(
        &self,
        params: PipelineListParams,
    ) -> Result<WorkspacePipelineHealthSummaryResponse>;

    /// Create a pipeline referencing an approved policy version and append an audit entry.
    async fn create_pipeline(
        &self,
        actor: &AuthUser,
        req: CreatePipelineRequest,
    ) -> Result<Pipeline>;

    /// Clone an existing pipeline with optional overrides and append an audit entry.
    async fn clone_pipeline(
        &self,
        actor: &AuthUser,
        source_pipeline_id: Uuid,
        req: ClonePipelineRequest,
    ) -> Result<Pipeline>;

    /// Update an existing pipeline when no active run exists and append an audit entry.
    async fn update_pipeline(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        req: UpdatePipelineRequest,
    ) -> Result<Pipeline>;

    /// Export a pipeline's portable configuration as a versioned JSON bundle.
    async fn export_pipeline(
        &self,
        workspace_id: Uuid,
        pipeline_id: Uuid,
    ) -> Result<PipelineExport>;

    /// Import a versioned pipeline JSON bundle to create or update a pipeline atomically
    /// and append an audit entry.
    async fn import_pipeline(
        &self,
        actor: &AuthUser,
        req: ImportPipelineRequest,
    ) -> Result<Pipeline>;

    /// Delete an idle pipeline while preserving historical runs, compliance reports, and lineage.
    async fn delete_pipeline(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
    ) -> Result<DeletePipelineResponse>;

    /// Update a pipeline's UTC cron schedule and active/paused state and append an audit entry.
    async fn update_pipeline_schedule(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        req: UpdatePipelineScheduleRequest,
    ) -> Result<Pipeline>;

    /// Bulk pause or resume scheduled pipelines and append an audit entry for updated records.
    async fn bulk_update_pipeline_schedule(
        &self,
        actor: &AuthUser,
        req: BulkPipelineScheduleRequest,
    ) -> Result<BulkPipelineScheduleResponse>;

    /// Evaluate all due scheduled pipelines at `now`, enforcing approved-policy governance,
    /// schema-drift gates, pre-run freshness discovery gating, and single-active-run overlap
    /// protection, and return the recorded outcomes.
    async fn evaluate_scheduled_pipelines(
        &self,
        now: Timestamp,
    ) -> Result<Vec<ScheduledTickOutcome>>;

    /// Immediately resolve any scheduled pipelines deferred on `job_id` once that discovery job
    /// reaches a terminal state (`completed`, `failed`, or `cancelled`).
    async fn resolve_deferred_pipelines_for_discovery_job(
        &self,
        job_id: Uuid,
        now: Timestamp,
    ) -> Result<Vec<ScheduledTickOutcome>>;

    /// Compute a deterministic dry-run plan for a pipeline without mutating state.
    async fn dry_run_pipeline(&self, pipeline_id: Uuid) -> Result<DryRunResponse>;

    /// Compute on-read sync trend points and per-table freshness for a pipeline's recent runs.
    async fn get_pipeline_sync_summary(
        &self,
        pipeline_id: Uuid,
        limit: Option<usize>,
    ) -> Result<PipelineSyncSummaryResponse>;

    /// Return a normalized, newest-first, pipeline-scoped timeline merging runs, config/schedule
    /// edits, auto-pause events, and policy-scoped schema changes.
    async fn get_pipeline_timeline(
        &self,
        pipeline_id: Uuid,
        params: PipelineTimelineParams,
    ) -> Result<PipelineTimelineResponse>;

    /// List all persisted committed table watermarks for a pipeline.
    async fn list_pipeline_watermarks(
        &self,
        pipeline_id: Uuid,
    ) -> Result<TableWatermarkListResponse>;

    /// Fetch the committed watermark for a specific table within a pipeline, if any.
    async fn get_pipeline_table_watermark(
        &self,
        pipeline_id: Uuid,
        schema_name: &str,
        table_name: &str,
    ) -> Result<Option<TableWatermark>>;

    /// Atomically persist or update a committed table watermark for a pipeline after sink commit.
    #[expect(clippy::too_many_arguments)]
    async fn upsert_pipeline_table_watermark(
        &self,
        pipeline_id: Uuid,
        schema_name: &str,
        table_name: &str,
        watermark_column: &str,
        watermark_value: &str,
        watermark_type: &str,
        last_run_id: Option<Uuid>,
        last_delta_rows: u64,
    ) -> Result<TableWatermark>;

    /// Clear a persisted table watermark for a pipeline so the next run performs a full load,
    /// recording an audit entry without mutating the immutable policy version.
    async fn reset_pipeline_table_watermark(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        schema_name: &str,
        table_name: &str,
    ) -> Result<ResetTableWatermarkResponse>;

    /// Manually set or override a persisted table watermark cursor for an incremental table,
    /// validating and canonicalizing the value against the column's logical type and recording
    /// a `pipeline.watermark_updated` audit entry without mutating the immutable policy version.
    async fn set_pipeline_table_watermark(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        schema_name: &str,
        table_name: &str,
        req: SetTableWatermarkRequest,
    ) -> Result<TableWatermark>;

    /// Start a run, emit deterministic `run_partitions`, and append an audit entry.
    async fn start_run(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        req: StartRunRequest,
    ) -> Result<Run>;

    /// Queue a destination clear-only run (one clear partition per target table) without reading
    /// source data or modifying the approved policy, and append a `pipeline.clear` audit entry.
    async fn clear_pipeline(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        req: ClearPipelineRequest,
    ) -> Result<Run>;

    /// List pipeline runs sorted by `started_at` descending with optional filters and pagination.
    async fn list_runs(&self, params: RunListParams) -> Result<RunListResponse>;

    /// Fetch a run with its current partition states.
    async fn get_run(&self, run_id: Uuid) -> Result<Run>;

    /// Resolve pipeline and policy environment notification routing scope for a real-time event
    /// using direct point lookups and secondary indexes under a single store read lock.
    async fn resolve_notification_scope(
        &self,
        resource_kind: &str,
        resource_id: &str,
        parent_id: Option<&str>,
        route_context: Option<&RealtimeEventRouteContext>,
    ) -> Result<ResolvedEventScope>;

    /// Commit a run once all partitions are completed, generating an immutable compliance report
    /// and appending an audit entry.
    async fn commit_run(
        &self,
        actor: &AuthUser,
        run_id: Uuid,
        req: CommitRunRequest,
    ) -> Result<Run>;

    /// Transition a run into [`RunStatus::PostJob`] immediately after `sink.commit` succeeds,
    /// recording `commit_id` and `data_committed = true` while post-job SQL scripts execute.
    async fn start_run_post_job(
        &self,
        actor: &AuthUser,
        run_id: Uuid,
        req: StartPostJobRequest,
    ) -> Result<Run>;

    /// Record a post-job SQL script execution result for a run, appending a tamper-evident audit
    /// entry and transitioning the run to `Failed` when a `fail_run` script fails.
    async fn record_run_post_job_result(
        &self,
        actor: &AuthUser,
        run_id: Uuid,
        req: RecordPostJobResultRequest,
    ) -> Result<Run>;

    /// Abort a run before commit and append an audit entry.
    async fn abort_run(&self, actor: &AuthUser, run_id: Uuid, req: AbortRunRequest) -> Result<Run>;

    /// Retry failed partitions in place on an existing failed run, re-queuing unfinished work
    /// while preserving completed partitions, manifests, totals, and lineage.
    async fn retry_failed_partitions(
        &self,
        actor: &AuthUser,
        run_id: Uuid,
        req: RetryFailedPartitionsRequest,
    ) -> Result<Run>;

    /// Clear the persisted checkpoint cursor on a single non-leased, non-completed partition so
    /// its next execution starts from row 0, and append an atomic audit entry.
    async fn reset_partition_checkpoint(
        &self,
        actor: &AuthUser,
        run_id: Uuid,
        partition_id: &str,
    ) -> Result<Run>;

    /// Fetch the immutable compliance report for a committed run.
    async fn get_compliance_report(&self, run_id: Uuid) -> Result<ComplianceReport>;

    /// Fetch the immutable per-run privacy report with 1-to-6 column rankings for a committed run.
    async fn get_privacy_report(&self, run_id: Uuid) -> Result<RunPrivacyReport>;

    /// Fetch lineage edges recorded for a run.
    async fn get_lineage(&self, run_id: Uuid) -> Result<Vec<LineageEdge>>;

    /// Atomically lease the next pending or expired-lease partition for a worker (ADR 0010).
    async fn lease_next_partition(
        &self,
        req: LeasePartitionRequest,
        now: Timestamp,
    ) -> Result<Option<RunPartition>>;

    /// Atomically lease the next available unit of work across probe, discovery, and partition
    /// queues in strict priority order (`probe` > `discovery` > `partition` > `none`).
    async fn lease_next_work(&self, req: LeaseWorkRequest, now: Timestamp) -> Result<LeasedWork>;

    /// Renew a worker's active partition lease and optionally store a value-free checkpoint.
    async fn heartbeat_partition(
        &self,
        partition_row_id: Uuid,
        req: HeartbeatRequest,
        now: Timestamp,
    ) -> Result<RunPartition>;

    /// Idempotently mark a leased partition completed and store its write manifest & lineage.
    async fn complete_partition(
        &self,
        partition_row_id: Uuid,
        req: CompletePartitionRequest,
    ) -> Result<RunPartition>;

    /// Report a partition failure (returning to `pending` if retryable with attempts remaining).
    async fn fail_partition(
        &self,
        partition_row_id: Uuid,
        req: FailPartitionRequest,
    ) -> Result<RunPartition> {
        self.fail_partition_at(partition_row_id, req, Timestamp::now())
            .await
            .map(|outcome| outcome.partition)
    }

    /// Report a partition failure at an explicit timestamp, updating consecutive failure streaks
    /// and returning any warning or auto-disable alert triggered on the parent pipeline.
    async fn fail_partition_at(
        &self,
        partition_row_id: Uuid,
        req: FailPartitionRequest,
        now: Timestamp,
    ) -> Result<FailPartitionOutcome>;

    /// Append a bounded batch of structured, redacted log entries for an actively leased partition.
    ///
    /// Returns the parent `run_id` alongside the ingestion summary so the API layer can emit a
    /// `RunUpdated` real-time hint.
    async fn push_partition_logs(
        &self,
        partition_row_id: Uuid,
        req: PushPartitionLogsRequest,
        now: Timestamp,
    ) -> Result<(Uuid, PushPartitionLogsResponse)>;

    /// Fetch paginated, filtered structured logs for a run.
    async fn list_run_logs(
        &self,
        run_id: Uuid,
        params: RunLogListParams,
    ) -> Result<RunLogsResponse>;

    /// Fetch all retained structured logs across all partition attempts for download (capped at 1 MiB).
    async fn list_run_logs_for_download(
        &self,
        run_id: Uuid,
        mode: RunLogMode,
    ) -> Result<RunLogDownloadResult>;

    /// Append a custom audit event directly into the hash-chained & ML-DSA-65 signed audit log.
    async fn append_audit(&self, event: AuditEvent) -> Result<AuditEntry>;

    /// Return a paginated slice of audit entries in sequence order along with SHA-256 & ML-DSA-65
    /// verification status.
    async fn list_audit(&self, params: AuditListParams) -> Result<AuditListResponse>;

    /// Return up to `max_rows` (capped at [`MAX_AUDIT_EXPORT_LIMIT`]) filtered audit entries in
    /// sequence order for `GET /api/audit/export`.
    async fn list_audit_export(
        &self,
        params: AuditListParams,
        max_rows: usize,
    ) -> Result<AuditExportResult>;

    /// Aggregate workspace row and byte usage on demand across runs and partition manifests for
    /// `GET /api/usage/summary`.
    async fn get_usage_summary(&self, params: UsageQueryParams) -> Result<UsageSummaryResponse>;

    /// Return up to `max_rows` (capped at [`MAX_USAGE_EXPORT_LIMIT`]) flat run/table usage rows
    /// for `GET /api/usage/export`.
    async fn list_usage_export(
        &self,
        params: UsageQueryParams,
        max_rows: usize,
    ) -> Result<UsageExportResult>;

    /// Perform full SHA-256 hash-chain + NIST FIPS 204 `ML-DSA-65` signature verification across
    /// the audit log.
    async fn verify_audit_log(&self) -> Result<AuditVerifyResponse>;

    /// Render a DuckDB SQL view script for a lake sink in `workspace_id` (`docs/plan/02-architecture.md` §2.7).
    async fn render_duckdb_views(&self, workspace_id: Uuid, sink_ref: &str) -> Result<String>;

    /// Return active and retired public Post-Quantum Cryptography keys (`ML-KEM-768` + `ML-DSA-65`).
    async fn pqc_public_keys(&self) -> Result<PqcPublicKeysResponse>;

    /// Issue a short-lived, single-use random challenge token scoped to the active `ML-KEM-768`
    /// credential key for replay-resistant credential encapsulation.
    async fn issue_pqc_challenge(&self) -> Result<PqcChallengeResponse>;

    /// Atomically verify and consume `challenge`, reject replayed envelopes, and decapsulate a
    /// browser-sealed `ML-KEM-768 + AES-256-GCM` credential envelope bound to `aad` into a
    /// zeroizing secret buffer.
    async fn decrypt_pqc_credential(
        &self,
        aad: &str,
        challenge: &str,
        envelope: &PqcEncryptedEnvelope,
    ) -> Result<ZeroizingSecret>;

    /// Mint and persist an `ML-DSA-65` signed interactive session token (`unbak_pqt_...`) with
    /// sanitized client device and IP metadata for self-service session inventory.
    async fn mint_pqc_session_token_with_metadata(
        &self,
        user_id: Uuid,
        name: &str,
        expires_at: Timestamp,
        metadata: SessionClientMetadata,
    ) -> Result<ZeroizingSecret>;

    /// List active interactive sessions owned by `user_id` (excluding personal API tokens),
    /// flagging the session matching `current_token_hash` with `is_current: true`.
    ///
    /// Never returns raw bearer tokens or SHA-256 token hashes.
    async fn list_user_sessions(
        &self,
        user_id: Uuid,
        current_token_hash: &[u8; 32],
    ) -> Result<Vec<ActiveSessionSummary>>;

    /// Revoke a single active interactive session owned by `actor` without affecting other
    /// sessions or personal API tokens, appending a signed `auth.session_revoked` audit entry.
    ///
    /// Returns [`ServerError::NotFound`] if `session_id` does not exist, has expired, belongs to
    /// another user, or refers to a personal API token.
    async fn revoke_user_session(
        &self,
        actor: &AuthUser,
        session_id: Uuid,
    ) -> Result<RevokeSessionResponse>;

    /// Revoke all active interactive sessions owned by `actor` except `current_token_hash`,
    /// preserving personal API tokens, and append a signed `auth.sessions_revoked_other` audit
    /// entry.
    async fn logout_other_sessions(
        &self,
        actor: &AuthUser,
        current_token_hash: &[u8; 32],
    ) -> Result<LogoutOtherSessionsResponse>;

    /// Mint and persist a named personal `ML-DSA-65` API token (`unbak_pqt_...`) for `actor`,
    /// enforcing the per-user active token cap ([`MAX_ACTIVE_API_TOKENS_PER_USER`]) and recording
    /// a signed `auth.token.create` audit entry (never logging the cleartext secret).
    async fn create_personal_api_token(
        &self,
        actor: &AuthUser,
        req: CreateApiTokenRequest,
    ) -> Result<CreateApiTokenResponse>;

    /// List personal API token metadata owned by `user_id` ordered newest first (never returning
    /// cleartext secrets or SHA-256 hashes).
    async fn list_personal_api_tokens(&self, user_id: Uuid) -> Result<Vec<ApiTokenSummary>>;

    /// Revoke a single personal API token owned by `actor`, leaving other tokens and interactive
    /// sessions active, and recording a signed `auth.token.revoke` audit entry.
    ///
    /// Returns [`ServerError::NotFound`] when `token_id` does not exist or belongs to another user.
    async fn revoke_personal_api_token(
        &self,
        actor: &AuthUser,
        token_id: Uuid,
    ) -> Result<RevokeApiTokenResponse>;

    /// List all workspace-owned OAuth2 applications ordered newest first (never returning cleartext
    /// client secrets or Argon2id hashes).
    async fn list_oauth_applications(&self) -> Result<Vec<OAuthApplicationSummary>>;

    /// Create a workspace-owned OAuth2 application (`users:manage`), hashing the generated
    /// `client_secret` with Argon2id and recording a signed `auth.application.create` audit entry.
    async fn create_oauth_application(
        &self,
        actor: &AuthUser,
        req: CreateOAuthApplicationRequest,
    ) -> Result<CreateOAuthApplicationResponse>;

    /// Update an active workspace OAuth2 application's metadata, scopes, or token TTL
    /// (`users:manage`) and record a signed `auth.application.update` audit entry.
    async fn update_oauth_application(
        &self,
        actor: &AuthUser,
        app_id: Uuid,
        req: UpdateOAuthApplicationRequest,
    ) -> Result<OAuthApplicationSummary>;

    /// Rotate an active workspace OAuth2 application's `client_secret` (`users:manage`), optionally
    /// keeping the previous secret valid for `req.overlap_minutes` (0..=60), and record a signed
    /// `auth.application.rotate_secret` audit entry.
    async fn rotate_oauth_application_secret(
        &self,
        actor: &AuthUser,
        app_id: Uuid,
        req: RotateOAuthApplicationSecretRequest,
    ) -> Result<RotateOAuthApplicationSecretResponse>;

    /// Revoke a workspace OAuth2 application (`users:manage`), immediately invalidating its client
    /// credentials and any active minted bearer tokens, and record a signed
    /// `auth.application.revoke` audit entry.
    async fn revoke_oauth_application(
        &self,
        actor: &AuthUser,
        app_id: Uuid,
    ) -> Result<RevokeOAuthApplicationResponse>;

    /// Exchange OAuth2 `client_credentials` (`client_id` + `client_secret`) for a short-lived
    /// `ML-DSA-65` signed `unbak_pqt_` bearer access token.
    ///
    /// Protected by fail-fast [`Argon2Limiter::try_verify_password_async`] concurrency shedding
    /// and timing-equalized verification. Records signed `auth.oauth.token_failed` audit entries
    /// on credential/scope failures without ever logging cleartext secrets.
    async fn exchange_oauth_client_credentials(
        &self,
        client_id: &str,
        client_secret: ZeroizingSecret,
        requested_scope: Option<&str>,
    ) -> Result<OAuthTokenResponse>;

    /// Cryptographically verify the `ML-DSA-65` signature and expiry of a `unbak_pqt_...` bearer token.
    async fn verify_pqc_token(&self, token: &ZeroizingSecret) -> Result<Uuid>;

    /// Rotate active `ML-KEM-768` and/or `ML-DSA-65` control-plane keypairs (`keys:manage`).
    ///
    /// Retired `ML-DSA-65` public verifying keys are preserved so historical audit entries and
    /// unexpired sessions remain verifiable.
    async fn rotate_pqc_keys(
        &self,
        actor: &AuthUser,
        req: RotatePqcKeysRequest,
    ) -> Result<PqcPublicKeysResponse>;

    /// List all local user accounts with their assigned roles, effective permissions, overrides,
    /// and active session counts.
    async fn list_users(&self) -> Result<Vec<UserProfile>>;

    /// Fetch a single user profile by ID.
    async fn get_user(&self, user_id: Uuid) -> Result<UserProfile>;

    /// Create a new local user account via the Admin API with built-in/custom roles and optional
    /// per-user permission overrides, recording an ML-DSA-65 signed audit entry.
    ///
    /// # Security invariants
    /// Implementations must enforce the privilege-subset check atomically with the mutation
    /// (inside the store write lock / transaction): the new user's effective permissions must be a
    /// subset of `actor`'s delegable permissions (`granted_permissions ⊆ delegable_permissions(actor)`),
    /// where `delegable_permissions(actor)` is `actor.permissions ∪ {samples:unmask, policies:approve}`
    /// when `actor` is an active full administrator holding both `users:manage` and `roles:manage`,
    /// and `actor.permissions` otherwise (narrow `users:manage`-only callers receive no delegation).
    /// Returns [`ServerError::Forbidden`] naming any unauthorized permissions and records
    /// `high_risk: true` in the signed audit log whenever high-risk or approver permissions are granted.
    #[expect(clippy::too_many_arguments)]
    async fn create_user_admin(
        &self,
        actor: &AuthUser,
        username: String,
        display_name: String,
        email: Option<String>,
        password_hash: String,
        roles: Vec<String>,
        permission_overrides: Vec<PermissionOverride>,
        pqc_transport: &str,
    ) -> Result<UserProfile>;

    /// List workspace user invitations (never includes raw invitation tokens).
    async fn list_user_invitations(&self) -> Result<Vec<UserInvitation>>;

    /// Create a single-use signed user invitation with salted token hash storage.
    async fn create_user_invitation(
        &self,
        actor: &AuthUser,
        req: CreateUserInvitationRequest,
    ) -> Result<CreatedUserInvitation>;

    /// Record the SMTP or manual-link delivery outcome for an existing invitation.
    async fn record_user_invitation_delivery(
        &self,
        invitation_id: Uuid,
        delivery_status: InvitationDeliveryStatus,
        delivery_error: Option<String>,
        sent_at: Option<Timestamp>,
    ) -> Result<UserInvitation>;

    /// Rotate an open or expired invitation's token (invalidating the prior token) and extend expiry.
    async fn resend_user_invitation(
        &self,
        actor: &AuthUser,
        invitation_id: Uuid,
    ) -> Result<CreatedUserInvitation>;

    /// Revoke a pending invitation so its token can no longer be redeemed.
    async fn revoke_user_invitation(
        &self,
        actor: &AuthUser,
        invitation_id: Uuid,
    ) -> Result<UserInvitation>;

    /// Validate a public invitation token without redeeming it.
    async fn validate_user_invitation(&self, raw_token: &str)
    -> Result<ValidateInvitationResponse>;

    /// Atomically redeem a valid single-use invitation token, create the user account, and mint
    /// an interactive bearer session.
    async fn accept_user_invitation(
        &self,
        raw_token: &str,
        password_hash: String,
        pqc_transport: &str,
        device: &str,
    ) -> Result<LoginResponse>;

    /// Create a 1-hour single-use password reset token if `identifier` matches an active user with
    /// a configured email address; returns `Ok(None)` otherwise to avoid leaking account existence.
    async fn create_password_reset_for_identifier(
        &self,
        identifier: &str,
    ) -> Result<Option<CreatedPasswordReset>>;

    /// Validate a public password reset token without redeeming it.
    async fn validate_password_reset(
        &self,
        raw_token: &str,
    ) -> Result<ValidatePasswordResetResponse>;

    /// Atomically redeem a valid single-use password reset token, update the user's password hash,
    /// and revoke all existing active sessions.
    async fn confirm_password_reset(
        &self,
        raw_token: &str,
        password_hash: String,
        pqc_transport: &str,
    ) -> Result<ConfirmPasswordResetResponse>;

    /// Update a user's display name, active status, roles, or permission overrides.
    ///
    /// Enforces self-lockout and last-active-admin protection and immediately revokes sessions
    /// whenever the account is deactivated or loses any permission.
    ///
    /// # Security invariants
    /// Implementations must enforce all of the following atomically with the mutation (inside the
    /// store write lock / transaction), returning [`ServerError::Forbidden`] on violation:
    /// - **Non-self-escalation:** When `user_id == actor.id()`, `next_perms` must not add any
    ///   permission absent from `prev_perms` and must satisfy `next_perms ⊆ actor.permissions`
    ///   (scoped approver delegation never applies to the caller's own account).
    /// - **Target-dominance (with scoped approver delegation for full admins):** When
    ///   `user_id != actor.id()`, the target user's current effective permissions must be a subset
    ///   of `delegable_permissions(actor)` (`target_prev_perms ⊆ delegable_permissions(actor)`),
    ///   where `delegable_permissions(actor)` extends `actor.permissions` with
    ///   `{samples:unmask, policies:approve}` only when `actor` holds both `users:manage` and
    ///   `roles:manage`.
    /// - **Privilege-subset:** When `user_id != actor.id()`, the target user's resulting effective
    ///   permissions must satisfy `next_perms ⊆ delegable_permissions(actor)`. Mutations touching
    ///   approver permissions must record `high_risk: true` in the signed audit log.
    async fn update_user(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
        req: UpdateUserRequest,
    ) -> Result<UserProfile>;

    /// Replace a user's Argon2id password hash and immediately revoke all active sessions.
    ///
    /// # Security invariants
    /// Implementations must enforce target-dominance atomically with the mutation:
    /// - For self (`user_id == actor.id()`): `target_prev_perms ⊆ actor.permissions`.
    /// - For other accounts (`user_id != actor.id()`): `target_prev_perms ⊆ delegable_permissions(actor)`,
    ///   where `delegable_permissions(actor)` adds `{samples:unmask, policies:approve}` only for
    ///   active full administrators holding both `users:manage` and `roles:manage`.
    ///
    /// **Local-auth trade-off (ADR 0012):** Because local accounts have no external IdP recovery
    /// path, this scoped exception permits a full administrator to reset another local approver's
    /// password (an intentional exception to unconditional `#64` target-dominance). It is mitigated
    /// by mandatory `high_risk: true` `ML-DSA-65`-signed audit logging, immediate session revocation,
    /// strict non-self-escalation, and unconditional four-eyes policy enforcement (`author_id != approver_id`).
    /// Returns [`ServerError::Forbidden`] if the target holds any permission outside the allowed set.
    async fn reset_user_password(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
        password_hash: String,
        pqc_transport: &str,
    ) -> Result<RevokeSessionsResponse>;

    /// Immediately revoke all active bearer tokens for `user_id`.
    ///
    /// # Security invariants
    /// Implementations must re-verify `actor` atomically under the write lock / transaction
    /// (failing closed with [`ServerError::Unauthorized`] if deleted/inactive and
    /// [`ServerError::Forbidden`] if lacking `users:manage`) and enforce target-dominance:
    /// `target_prev_perms ⊆ actor.permissions` for self, or
    /// `target_prev_perms ⊆ delegable_permissions(actor)` for other accounts (allowing full
    /// administrators holding both `users:manage` and `roles:manage` to revoke sessions on other
    /// approver accounts, with `high_risk: true` recorded in the signed audit log). Returns
    /// [`ServerError::Forbidden`] if the target holds any permission outside the allowed set.
    async fn revoke_user_sessions(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
    ) -> Result<RevokeSessionsResponse>;

    /// Rotate the authenticated caller's own local password after verifying `current_password`.
    ///
    /// Does not require `users:manage`. Implementations must verify `current_password` under the
    /// bounded `Argon2Limiter` (returning [`ServerError::TooManyRequests`] under saturation and
    /// [`ServerError::Unauthorized`] if incorrect), validate `new_password` strength, reject reuse
    /// of the identical password, hash `new_password` under `Argon2Limiter`, atomically replace the
    /// stored hash and revoke existing interactive sessions for `actor.id()` (and personal API
    /// tokens only when `revoke_api_tokens` is `true`), and append an `auth.password_changed`
    /// audit entry without leaking plaintext secrets.
    ///
    /// Returns the separate counts of previously active interactive sessions and personal API
    /// tokens revoked.
    async fn change_own_password(
        &self,
        actor: &AuthUser,
        current_password: ZeroizingSecret,
        new_password: ZeroizingSecret,
        pqc_transport: &str,
        revoke_api_tokens: bool,
        argon2_limiter: &Argon2Limiter,
    ) -> Result<PasswordChangeRevocations>;

    /// Revoke the caller's current bearer token hash and append an `auth.logout` audit entry.
    async fn logout_session(
        &self,
        actor: &AuthUser,
        token_hash: &[u8; 32],
    ) -> Result<LogoutResponse>;

    /// Permanently delete a local user account (rejects self-deletion and last-active-admin deletion).
    ///
    /// # Security invariants
    /// Implementations must enforce cross-user target-dominance atomically with the mutation:
    /// `target_prev_perms ⊆ delegable_permissions(actor)`, where `delegable_permissions(actor)`
    /// adds `{samples:unmask, policies:approve}` only when `actor` is an active full administrator
    /// holding both `users:manage` and `roles:manage` (documenting the scoped local-auth lifecycle
    /// exception in ADR 0012, audited with `high_risk: true`). Returns [`ServerError::Forbidden`]
    /// if the target holds any permission outside the allowed set.
    async fn delete_user(&self, actor: &AuthUser, user_id: Uuid) -> Result<DeleteUserResponse>;

    /// Create a scoped SCIM 2.0 bearer token (stored as SHA-256 hash), returning plaintext once.
    async fn create_scim_token(
        &self,
        actor: &AuthUser,
        req: CreateScimTokenRequest,
    ) -> Result<CreateScimTokenResponse>;

    /// List all SCIM 2.0 bearer tokens (metadata only; never hashes or plaintext).
    async fn list_scim_tokens(&self) -> Result<Vec<ScimTokenSummary>>;

    /// Revoke a SCIM 2.0 bearer token by ID and record a PQC-signed audit entry.
    async fn revoke_scim_token(&self, actor: &AuthUser, token_id: Uuid)
    -> Result<ScimTokenSummary>;

    /// Authenticate a raw SCIM bearer token by SHA-256 hash, updating `last_used_at`.
    async fn authenticate_scim_token(&self, token_hash: &[u8; 32]) -> Result<ScimTokenAuth>;

    /// List users for SCIM `/scim/v2/Users` (excluding local service accounts) with pushed-down
    /// filter evaluation and pagination.
    async fn scim_list_users(
        &self,
        filters: &[ScimFilterClause],
        offset: usize,
        limit: usize,
    ) -> Result<ScimListPage<ScimUserRecord>>;

    /// Fetch a single user for SCIM `GET /scim/v2/Users/{id}`.
    async fn scim_get_user(&self, user_id: Uuid) -> Result<ScimUserRecord>;

    /// Provision a new SCIM user via `POST /scim/v2/Users` and record a PQC-signed audit entry.
    async fn scim_create_user(
        &self,
        caller: &ScimTokenAuth,
        input: ScimUserCreateInput,
    ) -> Result<ScimUserRecord>;

    /// Replace or patch a SCIM user via `PUT` or `PATCH /scim/v2/Users/{id}`.
    ///
    /// Automatically revokes all active sessions and personal API tokens whenever `active`
    /// transitions to `false`, and rejects service accounts or last-admin deactivation.
    async fn scim_update_user(
        &self,
        caller: &ScimTokenAuth,
        user_id: Uuid,
        patch: ScimUserPatchInput,
        is_replace: bool,
    ) -> Result<ScimUserMutationResult>;

    /// Deactivate a SCIM user via `DELETE /scim/v2/Users/{id}`, revoking all active sessions
    /// and personal API tokens and recording a PQC-signed audit entry.
    async fn scim_deactivate_user(
        &self,
        caller: &ScimTokenAuth,
        user_id: Uuid,
    ) -> Result<ScimUserMutationResult>;

    /// List SCIM groups for `/scim/v2/Groups` with pushed-down filter evaluation and pagination.
    async fn scim_list_groups(
        &self,
        filters: &[ScimFilterClause],
        offset: usize,
        limit: usize,
    ) -> Result<ScimListPage<ScimGroupRecord>>;

    /// List SCIM group summaries for the admin console `GET /api/scim/groups`.
    async fn list_scim_group_summaries(&self) -> Result<Vec<ScimGroupSummary>>;

    /// Fetch a single SCIM group for `GET /scim/v2/Groups/{id}`.
    async fn scim_get_group(&self, group_id: Uuid) -> Result<ScimGroupRecord>;

    /// Create a SCIM group via `POST /scim/v2/Groups` and sync member roles immediately.
    async fn scim_create_group(
        &self,
        caller: &ScimTokenAuth,
        input: ScimGroupWriteInput,
    ) -> Result<ScimGroupMutationResult>;

    /// Replace a SCIM group via `PUT /scim/v2/Groups/{id}` and sync member roles immediately.
    async fn scim_replace_group(
        &self,
        caller: &ScimTokenAuth,
        group_id: Uuid,
        input: ScimGroupWriteInput,
    ) -> Result<ScimGroupMutationResult>;

    /// Patch a SCIM group via `PATCH /scim/v2/Groups/{id}` and sync member roles immediately.
    async fn scim_patch_group(
        &self,
        caller: &ScimTokenAuth,
        group_id: Uuid,
        patch: ScimGroupPatchInput,
    ) -> Result<ScimGroupMutationResult>;

    /// Delete a SCIM group via `DELETE /scim/v2/Groups/{id}` and recompute former member roles.
    async fn scim_delete_group(
        &self,
        caller: &ScimTokenAuth,
        group_id: Uuid,
    ) -> Result<ScimGroupMutationResult>;

    /// Update the unbak RBAC role mapped to a synced SCIM group and immediately sync all members.
    async fn update_scim_group_mapping(
        &self,
        actor: &AuthUser,
        group_id: Uuid,
        req: UpdateScimGroupMappingRequest,
    ) -> Result<(ScimGroupSummary, Vec<Uuid>)>;

    /// List recent SCIM lifecycle activity entries from the tamper-evident audit log.
    async fn list_scim_activity(&self, limit: usize) -> Result<Vec<ScimActivityEntry>>;

    /// List all built-in and custom RBAC roles with assigned permissions and user counts.
    async fn list_roles(&self) -> Result<Vec<RoleRecord>>;

    /// List the IDs of all users currently assigned to the given RBAC role name.
    async fn list_user_ids_for_role(&self, role_name: &str) -> Result<Vec<Uuid>>;

    /// Create a custom RBAC role with granular permissions.
    ///
    /// # Security invariants
    /// Implementations must enforce the privilege-subset check atomically with the mutation: every
    /// permission granted to the new role must be held by `actor`
    /// (`role_permissions ⊆ actor.permissions`), returning [`ServerError::Forbidden`] naming any
    /// unauthorized permissions.
    async fn create_role(&self, actor: &AuthUser, req: CreateRoleRequest) -> Result<RoleRecord>;

    /// Update a role's display name, description, or permission matrix.
    ///
    /// Preserves `users:manage` and `roles:manage` on the built-in `admin` role, prevents removing
    /// the last active administrator's access, and revokes active sessions for affected users when
    /// permissions are removed.
    ///
    /// # Security invariants
    /// Implementations must re-verify `actor` atomically under the write lock / transaction and
    /// enforce all of the following, returning [`ServerError::Forbidden`] on violation:
    /// - **Role target-dominance (always, including metadata-only updates):** Every permission
    ///   currently on the role must be held by `actor` (`prev_perms ⊆ actor.permissions`),
    ///   preventing callers from stripping permissions from higher-privileged roles to bypass
    ///   user target-dominance or editing metadata on roles they do not dominate.
    /// - **Non-self-escalation (when `req.permissions` is present):** Must reject adding any
    ///   permission to a role currently assigned to `actor`.
    /// - **Privilege-subset (when `req.permissions` is present):** Every permission in `next_perms`
    ///   must be held by `actor` (`next_perms ⊆ actor.permissions`).
    async fn update_role(
        &self,
        actor: &AuthUser,
        role_id: Uuid,
        req: UpdateRoleRequest,
    ) -> Result<RoleRecord>;

    /// Delete an unassigned custom role (built-in roles and roles assigned to users are rejected).
    ///
    /// # Security invariants
    /// Implementations must re-verify `actor` atomically under the write lock / transaction and
    /// enforce role target-dominance (`prev_perms ⊆ actor.permissions`), returning
    /// [`ServerError::Forbidden`] if the role holds any permission `actor` lacks.
    async fn delete_role(&self, actor: &AuthUser, role_id: Uuid) -> Result<DeleteRoleResponse>;

    /// List all named user groups with their assigned roles, members, and resolved effective permissions.
    async fn list_groups(&self) -> Result<Vec<UserGroupRecord>>;

    /// Fetch a single named user group by ID.
    async fn get_group(&self, group_id: Uuid) -> Result<UserGroupRecord>;

    /// Create a named user group with optional external OIDC claim binding and initial roles.
    async fn create_group(
        &self,
        actor: &AuthUser,
        req: CreateGroupRequest,
    ) -> Result<UserGroupRecord>;

    /// Update a user group's display name, description, external OIDC claim, or role bindings.
    async fn update_group(
        &self,
        actor: &AuthUser,
        group_id: Uuid,
        req: UpdateGroupRequest,
    ) -> Result<(UserGroupRecord, Vec<Uuid>)>;

    /// Delete a user group and immediately revoke active sessions for all affected members.
    async fn delete_group(
        &self,
        actor: &AuthUser,
        group_id: Uuid,
    ) -> Result<(DeleteGroupResponse, Vec<Uuid>)>;

    /// Add a user as a local member of a user group (enforcing separation of duties).
    async fn add_group_member(
        &self,
        actor: &AuthUser,
        group_id: Uuid,
        req: AddGroupMemberRequest,
    ) -> Result<UserGroupRecord>;

    /// Remove a user from a user group and immediately revoke their active sessions.
    async fn remove_group_member(
        &self,
        actor: &AuthUser,
        group_id: Uuid,
        user_id: Uuid,
    ) -> Result<UserGroupRecord>;

    /// Replace a user group's assigned RBAC roles, enforcing separation of duties and revoking
    /// active member sessions immediately when any role is removed.
    async fn set_group_roles(
        &self,
        actor: &AuthUser,
        group_id: Uuid,
        req: SetGroupRolesRequest,
    ) -> Result<(UserGroupRecord, Vec<Uuid>)>;

    /// List all configured outbound notification channels ordered by creation timestamp.
    async fn list_notification_channels(&self) -> Result<Vec<NotificationChannel>>;

    /// Subscribe to store-owned immutable [`NotificationRoutingSnapshot`] updates and the paired
    /// lock-free [`NotificationSubscriptionFilter`] without acquiring the primary store lock.
    fn subscribe_notification_routing(&self) -> NotificationRoutingSubscription;

    /// Fetch a single outbound notification channel by ID.
    async fn get_notification_channel(&self, channel_id: Uuid) -> Result<NotificationChannel>;

    /// Create a new outbound notification channel and append an `ML-DSA-65`-signed audit entry.
    async fn create_notification_channel(
        &self,
        actor: &AuthUser,
        req: CreateNotificationChannelRequest,
    ) -> Result<NotificationChannel>;

    /// Update an existing outbound notification channel and append an `ML-DSA-65`-signed audit entry.
    async fn update_notification_channel(
        &self,
        actor: &AuthUser,
        channel_id: Uuid,
        req: UpdateNotificationChannelRequest,
    ) -> Result<NotificationChannel>;

    /// Delete an outbound notification channel and append an `ML-DSA-65`-signed audit entry.
    async fn delete_notification_channel(
        &self,
        actor: &AuthUser,
        channel_id: Uuid,
    ) -> Result<DeleteNotificationChannelResponse>;

    /// Record a completed outbound notification delivery attempt in the bounded recent delivery log.
    async fn record_notification_delivery(&self, delivery: NotificationDelivery) -> Result<()>;

    /// Look up a single recent outbound notification delivery by ID.
    async fn get_notification_delivery(&self, delivery_id: Uuid) -> Result<NotificationDelivery>;

    /// List recent outbound notification deliveries for `workspace_id` ordered newest-first,
    /// optionally filtered by `channel_id` and bounded by `limit`.
    async fn list_notification_deliveries(
        &self,
        workspace_id: Uuid,
        channel_id: Option<Uuid>,
        limit: Option<usize>,
    ) -> Result<Vec<NotificationDelivery>>;

    /// Server-internal helper to unwrap a stored ADR 0008 envelope-encrypted secret into a
    /// zeroizing [`SecretBytes`] buffer, enforcing that the secret's `purpose` satisfies
    /// `is_allowed_purpose` before unwrapping.
    ///
    /// Callers must never log, serialize, or return the unwrapped bytes over HTTP.
    async fn unwrap_secret_bytes(
        &self,
        secret_id: Uuid,
        is_allowed_purpose: for<'a> fn(&'a str) -> bool,
    ) -> Result<SecretBytes>;

    /// Server-internal helper to unwrap a stored webhook signing secret into a zeroizing
    /// [`SecretBytes`] buffer, rejecting any secret whose `purpose` is not permitted by
    /// [`is_allowed_webhook_secret_purpose`].
    async fn unwrap_webhook_signing_secret(&self, secret_id: Uuid) -> Result<SecretBytes> {
        self.unwrap_secret_bytes(secret_id, is_allowed_webhook_secret_purpose)
            .await
    }

    /// Server-internal helper to unwrap a stored workspace SMTP relay credential into a zeroizing
    /// [`SecretBytes`] buffer, rejecting any secret whose `purpose` is not permitted by
    /// [`is_allowed_smtp_secret_purpose`].
    async fn unwrap_smtp_credential_secret(&self, secret_id: Uuid) -> Result<SecretBytes> {
        self.unwrap_secret_bytes(secret_id, is_allowed_smtp_secret_purpose)
            .await
    }

    /// Fetch the current workspace-level self-service signup policy.
    async fn get_signup_settings(&self) -> Result<WorkspaceSignupSettings>;

    /// Update the workspace-level self-service signup policy and append an `ML-DSA-65`-signed
    /// audit entry.
    async fn update_signup_settings(
        &self,
        actor: &AuthUser,
        req: UpdateWorkspaceSignupSettingsRequest,
    ) -> Result<WorkspaceSignupSettings>;

    /// Complete opt-in self-service registration for a new user whose email domain matches the
    /// workspace allowlist, binding the configured default least-privilege role, recording a
    /// signed audit event, and minting an `ML-DSA-65` session token.
    async fn signup_user(
        &self,
        username: String,
        display_name: String,
        email: String,
        password_hash: String,
        pqc_transport: &str,
        device: &str,
    ) -> Result<LoginResponse>;

    /// Fetch the current workspace-level SMTP relay configuration (never returns raw passwords).
    async fn get_smtp_settings(&self) -> Result<WorkspaceSmtpSettings>;

    /// Create or update the workspace-level SMTP relay configuration and append an
    /// `ML-DSA-65`-signed audit entry.
    async fn update_smtp_settings(
        &self,
        actor: &AuthUser,
        req: UpdateWorkspaceSmtpSettingsRequest,
    ) -> Result<WorkspaceSmtpSettings>;

    /// Clear the workspace-level SMTP relay configuration and append an `ML-DSA-65`-signed audit
    /// entry.
    async fn clear_smtp_settings(&self, actor: &AuthUser) -> Result<WorkspaceSmtpSettings>;

    /// List all persisted live runtime environment setting overrides keyed by setting name.
    async fn list_runtime_setting_overrides(
        &self,
    ) -> Result<BTreeMap<String, RuntimeEnvironmentSettingOverride>>;

    /// Persist a validated live runtime environment setting override and append an
    /// `ML-DSA-65`-signed audit entry.
    async fn upsert_runtime_setting_override(
        &self,
        actor: &AuthUser,
        key: &str,
        value: serde_json::Value,
    ) -> Result<RuntimeEnvironmentSettingOverride>;

    /// Delete a persisted live runtime environment setting override (restoring startup/default
    /// behavior) and append an `ML-DSA-65`-signed audit entry. Returns `true` if an override existed.
    async fn delete_runtime_setting_override(&self, actor: &AuthUser, key: &str) -> Result<bool>;

    /// Validate that `actor` is authorized to bind or reuse `secret_id` for a draft SMTP relay
    /// test targeting `(host, port)` without persisting any changes.
    async fn validate_smtp_secret_binding(
        &self,
        actor: &AuthUser,
        host: &str,
        port: u16,
        secret_id: Option<Uuid>,
    ) -> Result<()>;

    /// Validate that `actor` is authorized to bind or reuse `secret_id` and any secret-backed
    /// `custom_headers` for a draft notification channel test targeting `(kind, url)` without
    /// persisting any changes.
    async fn validate_notification_channel_secret_binding(
        &self,
        actor: &AuthUser,
        channel_id: Option<Uuid>,
        kind: NotificationChannelKind,
        url: &str,
        secret_id: Option<Uuid>,
        custom_headers: &[WebhookCustomHeader],
    ) -> Result<()>;
}

/// Maximum number of allowed email domains that may be configured for self-service signup.
pub const MAX_SIGNUP_ALLOWED_DOMAINS: usize = 100;

/// Maximum UTF-8 byte length of a user display name.
pub const MAX_DISPLAY_NAME_LEN: usize = 128;

/// Validate and normalize a single self-service signup email domain (e.g. `acme.com`).
///
/// Trims whitespace, strips a single optional leading `@`, lowercases ASCII, and enforces
/// RFC-style DNS hostname labels (`[a-z0-9-]`, no leading/trailing `-`, at least one dot,
/// no wildcards, total length `<= 253`, label length `1..=63`).
///
/// # Errors
/// Returns [`ServerError::Validation`] if the domain is empty, malformed, or contains wildcards
/// or control/whitespace characters.
pub fn validate_signup_domain(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix('@').unwrap_or(trimmed).trim();
    if stripped.is_empty() {
        return Err(ServerError::Validation(
            "allowed email domain must be non-empty".to_owned(),
        ));
    }
    if stripped.len() > 253 {
        return Err(ServerError::Validation(
            "allowed email domain must be at most 253 characters".to_owned(),
        ));
    }
    if stripped
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(ServerError::Validation(
            "allowed email domain must not contain whitespace or control characters".to_owned(),
        ));
    }
    let normalized = stripped.to_ascii_lowercase();
    let labels: Vec<&str> = normalized.split('.').collect();
    if labels.len() < 2 {
        return Err(ServerError::Validation(format!(
            "allowed email domain `{normalized}` must include a dot (e.g. acme.com)"
        )));
    }
    for label in &labels {
        if label.is_empty() || label.len() > 63 {
            return Err(ServerError::Validation(format!(
                "allowed email domain `{normalized}` contains an invalid DNS label"
            )));
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err(ServerError::Validation(format!(
                "allowed email domain `{normalized}` labels must not start or end with `-`"
            )));
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(ServerError::Validation(format!(
                "allowed email domain `{normalized}` may only contain ASCII letters, digits, hyphens, and dots"
            )));
        }
    }
    Ok(normalized)
}

/// Validate, normalize, and case-insensitively deduplicate the workspace signup domain allowlist.
///
/// # Errors
/// Returns [`ServerError::Validation`] if any domain is invalid or the list exceeds
/// [`MAX_SIGNUP_ALLOWED_DOMAINS`].
pub fn validate_signup_allowed_domains(domains: &[String]) -> Result<Vec<String>> {
    let mut deduped = Vec::with_capacity(domains.len().min(MAX_SIGNUP_ALLOWED_DOMAINS));
    for raw in domains {
        let normalized = validate_signup_domain(raw)?;
        if !deduped.contains(&normalized) {
            if deduped.len() >= MAX_SIGNUP_ALLOWED_DOMAINS {
                return Err(ServerError::Validation(format!(
                    "self-service signup allowlist may contain at most {MAX_SIGNUP_ALLOWED_DOMAINS} domains"
                )));
            }
            deduped.push(normalized);
        }
    }
    Ok(deduped)
}

/// Extract the lowercase domain portion of a normalized email address (`local@domain`).
pub fn email_domain(normalized_email: &str) -> Option<String> {
    let (_, domain) = normalized_email.rsplit_once('@')?;
    let trimmed = domain.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_ascii_lowercase())
}

/// Returns `true` when `role_name` or its granted `permissions` are considered high-risk and
/// therefore forbidden as the automatic default role for self-service signup.
///
/// Blocks `admin`, `approver`, and any custom role containing at least one high-risk permission
/// ([`Permission::is_high_risk`]).
pub fn is_high_risk_signup_role(role_name: &str, permissions: &[Permission]) -> bool {
    role_name == Role::Admin.as_str()
        || role_name == Role::Approver.as_str()
        || permissions.iter().any(|p| p.is_high_risk())
}

/// Validate a local login username (`^[A-Za-z0-9._-]{2,64}$`).
///
/// # Errors
/// Returns [`ServerError::Validation`] if `username` violates length or character rules.
pub fn validate_username(username: &str) -> Result<()> {
    if !(2..=64).contains(&username.len()) {
        return Err(ServerError::Validation(
            "username must be between 2 and 64 characters".to_owned(),
        ));
    }
    if !username
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(ServerError::Validation(
            "username may only contain ASCII letters, digits, `.`, `_`, or `-`".to_owned(),
        ));
    }
    Ok(())
}

/// Validate a custom role slug (`^[a-z][a-z0-9_]{1,47}$`).
///
/// # Errors
/// Returns [`ServerError::Validation`] if `slug` violates length or character rules.
pub fn validate_role_slug(slug: &str) -> Result<()> {
    if !(2..=48).contains(&slug.len()) {
        return Err(ServerError::Validation(
            "role slug must be between 2 and 48 characters".to_owned(),
        ));
    }
    let bytes = slug.as_bytes();
    if !bytes[0].is_ascii_lowercase() {
        return Err(ServerError::Validation(
            "role slug must start with a lowercase ASCII letter".to_owned(),
        ));
    }
    if !bytes
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err(ServerError::Validation(
            "role slug may only contain lowercase ASCII letters, digits, and `_`".to_owned(),
        ));
    }
    Ok(())
}

/// Validate minimum password strength for admin-created/reset local accounts (>= 8 characters).
///
/// # Errors
/// Returns [`ServerError::Validation`] if `password` is shorter than 8 bytes or exceeds 256 bytes.
pub fn validate_password_strength(password: &ZeroizingSecret) -> Result<()> {
    let len = password.expose_secret().len();
    if !(8..=256).contains(&len) {
        return Err(ServerError::Validation(
            "password must be between 8 and 256 characters".to_owned(),
        ));
    }
    Ok(())
}

/// Returns `true` when `permissions` grants full administrative governance (`users:manage` AND
/// `roles:manage`) used for last-active-admin lockout protection.
pub fn has_full_admin_permissions(permissions: &[Permission]) -> bool {
    permissions.contains(&Permission::UsersManage) && permissions.contains(&Permission::RolesManage)
}

/// Returns `true` when `action` is unconditionally forbidden for `label` in `lower-env`.
///
/// Mirrors `unbak_policy::PolicyCompiler`'s lower-env guardrails:
/// - `phi.direct` and `free_text_possible_phi` unconditionally forbid `keep`, `cast`, `generalize`,
///   `find_and_replace`, `event_timestamps`, and `noise` (while `categorical` requires
///   `differential_privacy: true` with `dp_min_category_count >= 15` and `dp_epsilon <= 2.0`,
///   checked via [`is_lower_env_action_forbidden_with_params`]).
/// - `secret` unconditionally forbids `keep`, `cast`, `redact`, `generalize`, `find_and_replace`,
///   `categorical`, `event_timestamps`,
///   and `noise`.
pub(crate) const fn is_lower_env_action_forbidden(
    label: ClassificationLabel,
    action: ColumnAction,
) -> bool {
    match label {
        ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi => matches!(
            action,
            ColumnAction::Keep
                | ColumnAction::Cast
                | ColumnAction::Generalize
                | ColumnAction::EventTimestamps
                | ColumnAction::Noise
                | ColumnAction::FindAndReplace
        ),
        ClassificationLabel::Secret => matches!(
            action,
            ColumnAction::Keep
                | ColumnAction::Cast
                | ColumnAction::Redact
                | ColumnAction::Generalize
                | ColumnAction::Categorical
                | ColumnAction::Continuous
                | ColumnAction::EventTimestamps
                | ColumnAction::Geo
                | ColumnAction::Noise
                | ColumnAction::FindAndReplace
        ),
        ClassificationLabel::PhiQuasi
        | ClassificationLabel::Pii
        | ClassificationLabel::Confidential
        | ClassificationLabel::Public => false,
    }
}

/// Returns `true` when `(action, params)` is forbidden for `label` in `lower-env`.
///
/// In addition to [`is_lower_env_action_forbidden`] (which unconditionally blocks `categorical`
/// and `continuous` on `secret`), enforces that on `phi.direct` / `free_text_possible_phi`:
/// - `categorical` requires `differential_privacy: true` with `dp_min_category_count >= 15`
///   and `dp_epsilon <= 2.0`, and
/// - `continuous` requires `differential_privacy: true` with `epsilon <= 2.0` and
///   `min_partition_size >= 25`.
#[must_use]
pub(crate) fn is_lower_env_action_forbidden_with_params(
    label: ClassificationLabel,
    action: ColumnAction,
    params: Option<&TransformParams>,
) -> bool {
    if is_lower_env_action_forbidden(label, action) {
        return true;
    }
    if matches!(
        label,
        ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi
    ) {
        if action == ColumnAction::Continuous {
            return !unbak_policy::is_lower_env_continuous_dp_allowed(
                params.and_then(|p| p.differential_privacy).unwrap_or(false),
                params
                    .and_then(|p| p.epsilon)
                    .map(unbak_policy::FiniteF64::get),
                params.and_then(|p| p.min_partition_size),
            );
        }
        if action == ColumnAction::Categorical {
            let dp = params.and_then(|p| p.differential_privacy).unwrap_or(false);
            let eps = params.and_then(|p| p.dp_epsilon);
            let min_count = params.and_then(|p| p.dp_min_category_count);
            return !unbak_policy::is_categorical_dp_lower_env_safe(dp, eps, min_count);
        }
        if action == ColumnAction::Geo {
            let min_cell_count = params
                .and_then(|p| p.min_cell_count)
                .unwrap_or(unbak_policy::DEFAULT_GEO_MIN_CELL_COUNT);
            return !unbak_policy::is_lower_env_geo_allowed(min_cell_count);
        }
    }
    if action == ColumnAction::ArrayMap {
        let on_err = params
            .and_then(|p| p.on_element_error)
            .unwrap_or(unbak_policy::ParseErrorFallback::Null);
        let fallback_forbidden = match label {
            ClassificationLabel::PhiDirect => on_err == unbak_policy::ParseErrorFallback::Keep,
            ClassificationLabel::Secret | ClassificationLabel::FreeTextPossiblePhi => matches!(
                on_err,
                unbak_policy::ParseErrorFallback::Keep | unbak_policy::ParseErrorFallback::Redact
            ),
            _ => false,
        };
        if fallback_forbidden {
            return true;
        }
        if let Some(elem) = params.and_then(|p| p.element_rule.as_deref()) {
            return is_lower_env_action_forbidden_with_params(
                label,
                elem.action,
                elem.transform_params.as_deref(),
            );
        }
    }
    false
}

/// Return the authoritative list of [`ColumnAction`] values forbidden for a column with `label`
/// in `environment`, derived directly from [`ColumnAction::ALL`] and [`is_lower_env_action_forbidden`].
#[must_use]
pub(crate) fn forbidden_actions_for_column(
    environment: PolicyEnvironment,
    label: Option<ClassificationLabel>,
) -> Vec<ColumnAction> {
    if !matches!(environment, PolicyEnvironment::LowerEnv) {
        return Vec::new();
    }
    let Some(label) = label else {
        return Vec::new();
    };
    ColumnAction::ALL
        .into_iter()
        .filter(|&action| is_lower_env_action_forbidden(label, action))
        .collect()
}

/// Validate a declarative [`PolicyDefinition`] against deny-by-default (ADR 0006) and lower-env
/// governance rules (`docs/plan/03-governance-deid.md` §3.2–3.3).
///
/// # Errors
/// Returns [`ServerError::Validation`] if:
/// - No tables or no columns are selected (deny-by-default).
/// - Duplicate tables or duplicate column names appear.
/// - Any row-rule `column_overrides` targets a column absent from `table.columns` or marked
///   [`ColumnAction::Drop`], or uses [`ColumnAction::Drop`] as an override action.
/// - `environment == PolicyEnvironment::LowerEnv` and any selected column lacks a classification,
///   any `phi.direct` or `free_text_possible_phi` column uses [`ColumnAction::Keep`],
///   [`ColumnAction::Cast`], [`ColumnAction::Generalize`], [`ColumnAction::Categorical`], or
///   [`ColumnAction::Noise`], or any `secret` column uses [`ColumnAction::Keep`],
///   [`ColumnAction::Cast`], [`ColumnAction::Redact`], [`ColumnAction::Generalize`],
///   [`ColumnAction::Categorical`], or [`ColumnAction::Noise`] (directly or via `column_overrides`).
pub fn validate_policy_definition(
    environment: PolicyEnvironment,
    definition: &PolicyDefinition,
) -> Result<()> {
    validate_policy_definition_with_lookup(environment, definition, |_, _, _| None)
}

/// Maximum character length allowed for a per-column policy comment.
pub const MAX_POLICY_COLUMN_COMMENT_LEN: usize = 500;

/// Normalize an optional per-column policy comment by trimming leading/trailing whitespace and
/// collapsing whitespace-only values to `None`.
#[must_use]
pub fn normalize_policy_column_comment(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Normalize an optional per-column output alias by trimming whitespace and collapsing
/// whitespace-only values or aliases equal to `source_column` to `None`.
#[must_use]
pub fn normalize_policy_column_output_name(
    source_column: &str,
    raw: Option<&str>,
) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty() && *s != source_column)
        .map(str::to_owned)
}

/// Normalize `output_name` on every column in `definition` in place before persisting:
/// - clears `output_name` on `Drop` columns (which are never emitted);
/// - trims whitespace and collapses blank or source-identical aliases to `None` on emitted columns.
pub fn normalize_policy_definition_output_names(definition: &mut PolicyDefinition) {
    for table in &mut definition.tables {
        for col in &mut table.columns {
            if col.action == ColumnAction::Drop {
                col.output_name = None;
            } else {
                col.output_name =
                    normalize_policy_column_output_name(&col.column, col.output_name.as_deref());
            }
        }
    }
}

/// Validate a declarative [`PolicyDefinition`] using a borrowed-key lookup closure for reviewed
/// catalog classifications.
///
/// The `catalog_lookup` closure is invoked only for [`PolicyEnvironment::LowerEnv`] policies.
///
/// # Errors
/// Returns [`ServerError::Validation`] for all [`validate_policy_definition`] failures and when a
/// `lower-env` column's supplied classification conflicts with its reviewed catalog classification.
pub(crate) fn validate_policy_definition_with_lookup(
    environment: PolicyEnvironment,
    definition: &PolicyDefinition,
    catalog_lookup: impl Fn(&str, &str, &str) -> Option<ClassificationLabel>,
) -> Result<()> {
    if definition.tables.is_empty() {
        return Err(ServerError::Validation(
            "policy definition must explicitly select at least one table".to_owned(),
        ));
    }

    let mut seen_tables = BTreeSet::new();
    for table in &definition.tables {
        if table.schema_name.trim().is_empty() || table.table_name.trim().is_empty() {
            return Err(ServerError::Validation(
                "policy table schema_name and table_name must be non-empty".to_owned(),
            ));
        }
        let table_key = format!("{}.{}", table.schema_name, table.table_name);
        if !seen_tables.insert(table_key.clone()) {
            return Err(ServerError::Validation(format!(
                "duplicate table `{table_key}` in policy definition"
            )));
        }
        if table.columns.is_empty() {
            return Err(ServerError::Validation(format!(
                "table `{table_key}` must explicitly allow-list at least one column"
            )));
        }

        if table.mode == crate::models::TableMode::Incremental {
            let Some(inc) = table.incremental.as_ref() else {
                return Err(ServerError::Validation(format!(
                    "table `{table_key}` uses `incremental` mode and requires `incremental` config"
                )));
            };
            if inc.replication_method == unbak_policy::IncrementalReplicationMethod::Watermark
                && inc.watermark_column.trim().is_empty()
            {
                return Err(ServerError::Validation(format!(
                    "table `{table_key}` `incremental.watermark_column` must be non-empty when `replication_method` is `watermark`"
                )));
            }
        } else if table.incremental.is_some() {
            return Err(ServerError::Validation(format!(
                "table `{table_key}` sets `incremental` config but mode is not `incremental`"
            )));
        }

        if let Some(raw_filter) = table.where_filter.as_deref() {
            let trimmed = raw_filter.trim();
            if matches!(
                table.mode,
                crate::models::TableMode::Truncate | crate::models::TableMode::PreserveDestination
            ) {
                let mode_label = match table.mode {
                    crate::models::TableMode::Truncate => "truncate",
                    crate::models::TableMode::PreserveDestination => "preserve_destination",
                    _ => "non-row-emitting",
                };
                return Err(ServerError::Validation(format!(
                    "table `{table_key}` cannot set `where_filter` when mode is `{mode_label}`"
                )));
            }
            if trimmed.is_empty() {
                return Err(ServerError::Validation(format!(
                    "table `{table_key}` `where_filter` must be non-empty when set"
                )));
            } else {
                unbak_policy::RowPredicate::parse(trimmed).map_err(|err| {
                    ServerError::Validation(format!(
                        "table `{table_key}` invalid `where_filter`: {err}"
                    ))
                })?;
            }
        }

        let mut seen_cols = BTreeSet::new();
        let mut seen_output_names = BTreeSet::new();
        let mut col_info: BTreeMap<&str, (Option<ClassificationLabel>, ColumnAction)> =
            BTreeMap::new();
        enum PolicyLinkGroup {
            Fake {
                first_col: String,
                key_name: Option<String>,
                entity_type: String,
            },
            Continuous {
                first_col: String,
                partition_by: Vec<String>,
                differential_privacy: bool,
                epsilon: Option<u64>,
                min_partition_size: Option<usize>,
                consistent: bool,
                key_name: Option<String>,
                consistent_with: Option<String>,
            },
        }
        let mut link_groups: BTreeMap<String, PolicyLinkGroup> = BTreeMap::new();
        for col in &table.columns {
            if col.column.trim().is_empty() {
                return Err(ServerError::Validation(format!(
                    "empty column name in table `{table_key}`"
                )));
            }
            if !seen_cols.insert(col.column.as_str()) {
                return Err(ServerError::Validation(format!(
                    "duplicate column `{}` in table `{table_key}`",
                    col.column
                )));
            }
            if col.action != ColumnAction::Drop {
                let resolved_output_name = match col.output_name.as_deref() {
                    Some(raw) => {
                        let trimmed = raw.trim();
                        if trimmed.is_empty() {
                            return Err(ServerError::Validation(format!(
                                "column `{table_key}.{}` output_name must not be blank",
                                col.column
                            )));
                        }
                        if !unbak_policy::is_valid_output_column_name(trimmed) {
                            return Err(ServerError::Validation(format!(
                                "column `{table_key}.{}` output_name `{trimmed}` must be a valid identifier (1..={} ASCII letters, digits, or `_`, starting with a letter or `_`)",
                                col.column,
                                unbak_policy::MAX_OUTPUT_COLUMN_NAME_LEN
                            )));
                        }
                        if unbak_policy::is_reserved_output_column_name(trimmed) {
                            return Err(ServerError::Validation(format!(
                                "column `{table_key}.{}` output_name `{trimmed}` cannot use the reserved `{}` metadata column prefix",
                                col.column,
                                unbak_policy::RESERVED_OUTPUT_COLUMN_PREFIX
                            )));
                        }
                        trimmed
                    }
                    None => col.column.as_str(),
                };
                if !seen_output_names.insert(resolved_output_name.to_ascii_lowercase()) {
                    return Err(ServerError::Validation(format!(
                        "duplicate output column name `{resolved_output_name}` in table `{table_key}`"
                    )));
                }
            }
            if let Some(comment) = col.comment.as_deref()
                && comment.chars().count() > MAX_POLICY_COLUMN_COMMENT_LEN
            {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` comment must be at most {MAX_POLICY_COLUMN_COMMENT_LEN} characters",
                    col.column
                )));
            }

            let effective_label = if environment == PolicyEnvironment::LowerEnv {
                let catalog_label = catalog_lookup(
                    table.schema_name.as_str(),
                    table.table_name.as_str(),
                    col.column.as_str(),
                );
                if let (Some(supplied), Some(expected)) = (col.classification, catalog_label)
                    && supplied != expected
                {
                    return Err(ServerError::Validation(format!(
                        "lower-env policy column `{table_key}.{}` classification `{}` conflicts with reviewed catalog classification `{}`",
                        col.column,
                        supplied.as_str(),
                        expected.as_str()
                    )));
                }
                let Some(label) = catalog_label.or(col.classification) else {
                    return Err(ServerError::Validation(format!(
                        "lower-env policy requires every selected column to be classified (`{table_key}.{}` is unclassified)",
                        col.column
                    )));
                };
                if is_lower_env_action_forbidden_with_params(
                    label,
                    col.action,
                    col.transform_params.as_ref(),
                ) {
                    let dp_hint = if col.action == ColumnAction::Continuous
                        && label != ClassificationLabel::Secret
                    {
                        " unless `transform_params.differential_privacy: true` with `epsilon <= 2.0` and `min_partition_size >= 25` is configured"
                    } else {
                        ""
                    };
                    return Err(ServerError::Validation(format!(
                        "lower-env policy forbids `{}` on {} column `{table_key}.{}`{dp_hint}",
                        col.action.as_str(),
                        label.as_str(),
                        col.column
                    )));
                }
                Some(label)
            } else {
                col.classification
            };

            if matches!(
                col.action,
                ColumnAction::CharacterScramble
                    | ColumnAction::Noise
                    | ColumnAction::Categorical
                    | ColumnAction::CustomCategorical
                    | ColumnAction::RandomNumber
                    | ColumnAction::RandomTimestamp
                    | ColumnAction::Continuous
                    | ColumnAction::EventTimestamps
                    | ColumnAction::Geo
            ) && let Some(key) = col.key_name.as_deref()
                && !key.trim().is_empty()
                && !action_supports_key_name_with_params(col.action, col.transform_params.as_ref())
            {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` `key_name` for `{}` requires `transform_params.consistent: true`",
                    col.column,
                    col.action.as_str()
                )));
            }
            validate_required_key_name(
                &format!("column `{table_key}.{}`", col.column),
                col.action,
                col.key_name.as_deref(),
            )?;
            if col.action == ColumnAction::ArrayMap
                && col
                    .key_name
                    .as_deref()
                    .is_some_and(|key| !key.trim().is_empty())
            {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `array_map` does not accept a top-level `key_name`; set `key_name` on `transform_params.element_rule` instead",
                    col.column,
                )));
            }

            if let Some(params) = col.transform_params.as_ref() {
                validate_transform_params(
                    col.action,
                    params,
                    Some(environment),
                    effective_label,
                    &format!("column `{table_key}.{}`", col.column),
                )?;
                if col.action == ColumnAction::Fake
                    && let Some(raw_group) = params.link_group.as_deref()
                {
                    let group = unbak_policy::validate_link_group(raw_group).map_err(|reason| {
                        ServerError::Validation(format!(
                            "column `{table_key}.{}` {reason}",
                            col.column
                        ))
                    })?;
                    let eff_key = col
                        .key_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let eff_entity = col
                        .entity_type
                        .as_deref()
                        .or(table.entity_type.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("patient")
                        .to_owned();
                    match link_groups.get(&group) {
                        Some(PolicyLinkGroup::Fake {
                            first_col,
                            key_name: expected_key,
                            entity_type: expected_entity,
                        }) => {
                            if eff_key != *expected_key {
                                return Err(ServerError::Validation(format!(
                                    "link_group `{group}` on `{table_key}` requires matching `key_name`: `{}` uses {:?}, but `{first_col}` uses {expected_key:?}",
                                    col.column, eff_key
                                )));
                            }
                            if eff_entity != *expected_entity {
                                return Err(ServerError::Validation(format!(
                                    "link_group `{group}` on `{table_key}` requires matching `entity_type`: `{}` uses `{eff_entity}`, but `{first_col}` uses `{expected_entity}`",
                                    col.column
                                )));
                            }
                        }
                        Some(PolicyLinkGroup::Continuous { first_col, .. }) => {
                            return Err(ServerError::Validation(format!(
                                "link_group `{group}` on `{table_key}` cannot mix `fake` column `{}` with `continuous` column `{first_col}`",
                                col.column
                            )));
                        }
                        None => {
                            link_groups.insert(
                                group,
                                PolicyLinkGroup::Fake {
                                    first_col: col.column.clone(),
                                    key_name: eff_key,
                                    entity_type: eff_entity,
                                },
                            );
                        }
                    }
                } else if col.action == ColumnAction::Continuous
                    && let Some(raw_group) = params.link_group.as_deref()
                {
                    let group = unbak_policy::validate_link_group(raw_group).map_err(|reason| {
                        ServerError::Validation(format!(
                            "column `{table_key}.{}` {reason}",
                            col.column
                        ))
                    })?;
                    let eff_part: Vec<String> = params
                        .partition_by
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .map(|s| s.trim().to_owned())
                        .filter(|s| !s.is_empty())
                        .collect();
                    let eff_dp = params.differential_privacy.unwrap_or(false);
                    let eff_eps = params.epsilon.map(|e| e.get().to_bits());
                    let eff_min_part = params.min_partition_size;
                    let eff_consistent = params.consistent.unwrap_or(false);
                    let eff_key = col
                        .key_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let eff_cwith = params
                        .consistent_with
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    match link_groups.get(&group) {
                        Some(PolicyLinkGroup::Continuous {
                            first_col,
                            partition_by,
                            differential_privacy,
                            epsilon,
                            min_partition_size,
                            consistent,
                            key_name,
                            consistent_with,
                        }) => {
                            if eff_part != *partition_by {
                                return Err(ServerError::Validation(format!(
                                    "continuous link_group `{group}` on `{table_key}` requires matching `partition_by` between `{}` and `{first_col}`",
                                    col.column
                                )));
                            }
                            if eff_dp != *differential_privacy
                                || eff_eps != *epsilon
                                || eff_min_part != *min_partition_size
                            {
                                return Err(ServerError::Validation(format!(
                                    "continuous link_group `{group}` on `{table_key}` requires matching differential privacy settings between `{}` and `{first_col}`",
                                    col.column
                                )));
                            }
                            if eff_consistent != *consistent
                                || eff_key != *key_name
                                || eff_cwith != *consistent_with
                            {
                                return Err(ServerError::Validation(format!(
                                    "continuous link_group `{group}` on `{table_key}` requires matching consistency settings between `{}` and `{first_col}`",
                                    col.column
                                )));
                            }
                        }
                        Some(PolicyLinkGroup::Fake { first_col, .. }) => {
                            return Err(ServerError::Validation(format!(
                                "link_group `{group}` on `{table_key}` cannot mix `continuous` column `{}` with `fake` column `{first_col}`",
                                col.column
                            )));
                        }
                        None => {
                            link_groups.insert(
                                group,
                                PolicyLinkGroup::Continuous {
                                    first_col: col.column.clone(),
                                    partition_by: eff_part,
                                    differential_privacy: eff_dp,
                                    epsilon: eff_eps,
                                    min_partition_size: eff_min_part,
                                    consistent: eff_consistent,
                                    key_name: eff_key,
                                    consistent_with: eff_cwith,
                                },
                            );
                        }
                    }
                }
            } else if matches!(
                col.action,
                ColumnAction::JsonMask | ColumnAction::XmlMask | ColumnAction::HtmlMask
            ) {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `{}` requires `transform_params.path_rules` with at least one path rule",
                    col.column,
                    col.action.as_str()
                )));
            } else if col.action == ColumnAction::CsvMask {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `csv_mask` requires `transform_params` with at least one `index_rules` entry or a `default_rule`",
                    col.column
                )));
            } else if col.action == ColumnAction::RegexMask {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `regex_mask` requires `transform_params.regex_rules` with at least one regex rule",
                    col.column
                )));
            } else if col.action == ColumnAction::FindAndReplace {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `find_and_replace` requires non-empty `transform_params.find`",
                    col.column
                )));
            } else if col.action == ColumnAction::CustomCategorical {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `custom_categorical` requires `transform_params.values` with at least one category value",
                    col.column
                )));
            } else if col.action == ColumnAction::RandomNumber {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `random_number` requires `transform_params.min` and `transform_params.max` with min < max",
                    col.column
                )));
            } else if col.action == ColumnAction::RandomTimestamp {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `random_timestamp` requires `transform_params.start_timestamp` and `transform_params.end_timestamp` with start_timestamp < end_timestamp",
                    col.column
                )));
            } else if col.action == ColumnAction::Template {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `template` requires `transform_params.template`",
                    col.column
                )));
            } else if col.action == ColumnAction::ArrayMap {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `array_map` requires `transform_params.element_rule`",
                    col.column
                )));
            } else if col.action == ColumnAction::Algebraic {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `algebraic` requires `transform_params.expression`",
                    col.column
                )));
            } else if col.action == ColumnAction::CrossTableSum {
                return Err(ServerError::Validation(format!(
                    "column `{table_key}.{}` action `cross_table_sum` requires `transform_params.child_table` and `transform_params.child_column`",
                    col.column
                )));
            }

            col_info.insert(col.column.as_str(), (effective_label, col.action));
        }

        for (row_idx, row_rule) in table.rows.iter().enumerate() {
            if let Some(raw_exclude) = row_rule.exclude_when.as_deref() {
                let trimmed = raw_exclude.trim();
                if trimmed.is_empty() {
                    return Err(ServerError::Validation(format!(
                        "table `{table_key}` row rule #{} `exclude_when` must be non-empty when set",
                        row_idx + 1
                    )));
                }
                unbak_policy::RowPredicate::parse(trimmed).map_err(|err| {
                    ServerError::Validation(format!(
                        "table `{table_key}` row rule #{} invalid `exclude_when` predicate: {err}",
                        row_idx + 1
                    ))
                })?;
            }
            if let Some(raw_when) = row_rule.when.as_deref() {
                let trimmed = raw_when.trim();
                if trimmed.is_empty() {
                    return Err(ServerError::Validation(format!(
                        "table `{table_key}` row rule #{} `when` must be non-empty when set",
                        row_idx + 1
                    )));
                }
                unbak_policy::RowPredicate::parse(trimmed).map_err(|err| {
                    ServerError::Validation(format!(
                        "table `{table_key}` row rule #{} invalid `when` predicate: {err}",
                        row_idx + 1
                    ))
                })?;
            }
            for (col_name, override_spec) in &row_rule.column_overrides {
                let Some((label_opt, base_action)) = col_info.get(col_name.as_str()).copied()
                else {
                    return Err(ServerError::Validation(format!(
                        "row rule override targets unlisted column `{table_key}.{col_name}`"
                    )));
                };
                if base_action == ColumnAction::Drop {
                    return Err(ServerError::Validation(format!(
                        "row rule override targets dropped column `{table_key}.{col_name}`"
                    )));
                }
                let override_action = override_spec.action();
                if override_action == ColumnAction::Drop {
                    return Err(ServerError::Validation(format!(
                        "row rule override on `{table_key}.{col_name}` cannot use `drop`; use `null` instead"
                    )));
                }
                if override_action == ColumnAction::CrossTableSum {
                    return Err(ServerError::Validation(format!(
                        "row rule override on `{table_key}.{col_name}` cannot use `cross_table_sum`; configure it on the column rule"
                    )));
                }
                if override_action == ColumnAction::EventTimestamps {
                    return Err(ServerError::Validation(format!(
                        "row rule override on `{table_key}.{col_name}` cannot use `event_timestamps`; configure `event_timestamps` on the base column rule"
                    )));
                }
                if override_action == ColumnAction::Geo {
                    return Err(ServerError::Validation(format!(
                        "row rule override on `{table_key}.{col_name}` cannot use `geo`; configure `geo` on the base column rule"
                    )));
                }
                if environment == PolicyEnvironment::LowerEnv
                    && let Some(label) = label_opt
                    && is_lower_env_action_forbidden_with_params(
                        label,
                        override_action,
                        override_spec.transform_params(),
                    )
                {
                    return Err(ServerError::Validation(format!(
                        "lower-env row rule forbids `{}` override on {} column `{table_key}.{col_name}`",
                        override_action.as_str(),
                        label.as_str()
                    )));
                }
                validate_required_key_name(
                    &format!("row rule override `{table_key}.{col_name}`"),
                    override_action,
                    override_spec.key_name(),
                )?;
                if let Some(key) = override_spec.key_name() {
                    let trimmed_key = key.trim();
                    if !trimmed_key.is_empty() {
                        if !action_supports_key_name_with_params(
                            override_action,
                            override_spec.transform_params(),
                        ) {
                            return Err(unsupported_key_name_error(
                                &format!("row rule override `{table_key}.{col_name}`"),
                                override_action,
                            ));
                        }
                        if trimmed_key.len() > MAX_TRANSFORM_PRESET_KEY_NAME_LEN {
                            return Err(ServerError::Validation(format!(
                                "row rule override `{table_key}.{col_name}` `key_name` exceeds maximum of {MAX_TRANSFORM_PRESET_KEY_NAME_LEN} bytes"
                            )));
                        }
                    }
                }
                if let Some(params) = override_spec.transform_params() {
                    validate_transform_params(
                        override_action,
                        params,
                        Some(environment),
                        label_opt,
                        &format!("row rule override `{table_key}.{col_name}`"),
                    )?;
                } else if matches!(
                    override_action,
                    ColumnAction::JsonMask | ColumnAction::XmlMask | ColumnAction::HtmlMask
                ) {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `{}` requires `transform_params.path_rules` with at least one path rule",
                        override_action.as_str()
                    )));
                } else if override_action == ColumnAction::CsvMask {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `csv_mask` requires `transform_params` with at least one `index_rules` entry or a `default_rule`"
                    )));
                } else if override_action == ColumnAction::RegexMask {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `regex_mask` requires `transform_params.regex_rules` with at least one regex rule"
                    )));
                } else if override_action == ColumnAction::FindAndReplace {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `find_and_replace` requires non-empty `transform_params.find`"
                    )));
                } else if override_action == ColumnAction::CustomCategorical {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `custom_categorical` requires `transform_params.values` with at least one category value"
                    )));
                } else if override_action == ColumnAction::RandomNumber {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `random_number` requires `transform_params.min` and `transform_params.max` with min < max"
                    )));
                } else if override_action == ColumnAction::RandomTimestamp {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `random_timestamp` requires `transform_params.start_timestamp` and `transform_params.end_timestamp` with start_timestamp < end_timestamp"
                    )));
                } else if override_action == ColumnAction::Template {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `template` requires `transform_params.template`"
                    )));
                } else if override_action == ColumnAction::Algebraic {
                    return Err(ServerError::Validation(format!(
                        "row rule override `{table_key}.{col_name}` action `algebraic` requires `transform_params.expression`"
                    )));
                }
            }
        }

        validate_table_template_dag(table, &table_key, &col_info, environment)?;
        validate_table_event_timestamps(table, &table_key, &col_info, environment)?;
        validate_table_geo_groups(table, &table_key)?;
    }

    if let Some(ref sub) = definition.subsetting {
        if sub.targets.is_empty() {
            return Err(ServerError::Validation(
                "subsetting targets must be non-empty".to_owned(),
            ));
        }
        if sub.seed_ref.trim().is_empty() {
            return Err(ServerError::Validation(
                "subsetting seed_ref must be non-empty".to_owned(),
            ));
        }
        let mut seen_targets: BTreeSet<String> = BTreeSet::new();
        for target in &sub.targets {
            if !target.sample_percent.is_finite()
                || !(0.01..=100.0).contains(&target.sample_percent)
            {
                return Err(ServerError::Validation(format!(
                    "subsetting sample_percent must be a finite number between 0.01 and 100 (got {})",
                    target.sample_percent
                )));
            }
            if target.target_schema.trim().is_empty() || target.target_table.trim().is_empty() {
                return Err(ServerError::Validation(
                    "subsetting target_schema and target_table must be non-empty".to_owned(),
                ));
            }
            let target_key = format!("{}.{}", target.target_schema, target.target_table);
            if !seen_targets.insert(target_key.clone()) {
                return Err(ServerError::Validation(format!(
                    "duplicate subsetting target table `{target_key}`"
                )));
            }
            let Some(target_rule) = definition.tables.iter().find(|t| {
                t.schema_name == target.target_schema && t.table_name == target.target_table
            }) else {
                return Err(ServerError::Validation(format!(
                    "subsetting target table `{target_key}` must be selected in the policy"
                )));
            };
            if target_rule.mode == crate::models::TableMode::Truncate {
                return Err(ServerError::Validation(format!(
                    "subsetting target table `{target_key}` cannot use `truncate` mode"
                )));
            }
            if target_rule.mode == crate::models::TableMode::PreserveDestination {
                return Err(ServerError::Validation(format!(
                    "subsetting target table `{target_key}` cannot use `preserve_destination` mode"
                )));
            }
            if target_rule.mode == crate::models::TableMode::Incremental {
                return Err(ServerError::Validation(format!(
                    "subsetting target table `{target_key}` cannot use `incremental` mode"
                )));
            }
            if let Some(raw_pred) = target.root_predicate.as_deref().map(str::trim)
                && !raw_pred.is_empty()
            {
                unbak_policy::RowPredicate::parse(raw_pred).map_err(|err| {
                    ServerError::Validation(format!(
                        "invalid subsetting root_predicate for `{target_key}`: {err}"
                    ))
                })?;
            }
        }
        for edge in &sub.cycle_break_edges {
            if edge.from_schema.trim().is_empty()
                || edge.from_table.trim().is_empty()
                || edge.constraint_name.trim().is_empty()
            {
                return Err(ServerError::Validation(
                    "subsetting cycle_break_edges entries must have non-empty from_schema, from_table, and constraint_name".to_owned(),
                ));
            }
            let edge_key = format!("{}.{}", edge.from_schema, edge.from_table);
            if !seen_tables.contains(&edge_key) {
                return Err(ServerError::Validation(format!(
                    "subsetting cycle-breaking edge references unselected table `{edge_key}`"
                )));
            }
        }
    }

    let mut seen_vfk_names: BTreeSet<&str> = BTreeSet::new();
    for vfk in definition.effective_virtual_foreign_keys() {
        let trimmed_name = vfk.name.trim();
        if trimmed_name.is_empty()
            || vfk.child_schema.trim().is_empty()
            || vfk.child_table.trim().is_empty()
            || vfk.parent_schema.trim().is_empty()
            || vfk.parent_table.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "virtual_foreign_keys entries must have non-empty name, child_schema, child_table, parent_schema, and parent_table".to_owned(),
            ));
        }
        if !seen_vfk_names.insert(trimmed_name) {
            return Err(ServerError::Validation(format!(
                "virtual_foreign_keys contains duplicate edge name `{trimmed_name}`"
            )));
        }
        let child_key = format!("{}.{}", vfk.child_schema, vfk.child_table);
        if !seen_tables.contains(&child_key) {
            return Err(ServerError::Validation(format!(
                "virtual foreign key `{trimmed_name}` references unselected child table `{child_key}`"
            )));
        }
        let parent_key = format!("{}.{}", vfk.parent_schema, vfk.parent_table);
        if !seen_tables.contains(&parent_key) {
            return Err(ServerError::Validation(format!(
                "virtual foreign key `{trimmed_name}` references unselected parent table `{parent_key}`"
            )));
        }
        if vfk.child_columns.is_empty()
            || vfk.parent_columns.is_empty()
            || vfk.child_columns.len() != vfk.parent_columns.len()
        {
            return Err(ServerError::Validation(format!(
                "virtual foreign key `{trimmed_name}` must have non-empty child_columns and parent_columns of equal length"
            )));
        }
        if vfk.child_columns.iter().any(|c| c.trim().is_empty())
            || vfk.parent_columns.iter().any(|c| c.trim().is_empty())
        {
            return Err(ServerError::Validation(format!(
                "virtual foreign key `{trimmed_name}` contains an empty column identifier"
            )));
        }
    }

    Ok(())
}

/// Validate sibling references, DAG acyclicity, and `lower-env` sibling guardrails for any
/// `template` or `algebraic` column rules or conditional row overrides in `table`.
fn validate_table_template_dag(
    table: &crate::models::PolicyTableRule,
    table_key: &str,
    col_info: &BTreeMap<&str, (Option<ClassificationLabel>, ColumnAction)>,
    environment: PolicyEnvironment,
) -> Result<()> {
    let mut deps_by_col: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    let mut check_rule = |action,
                          params: Option<&TransformParams>,
                          target_col: &str,
                          kind: &str| {
        let val_err = |msg: String| {
            ServerError::Validation(format!("{kind} `{table_key}.{target_col}` {msg}"))
        };
        let (deps, wrap_self_ref): (Vec<String>, bool) = match action {
            ColumnAction::Template => {
                let Some(raw) = params.and_then(|p| p.template.as_deref()) else {
                    return Ok(());
                };
                let compiled = unbak_policy::template::CompiledTemplate::parse(raw)
                    .map_err(|err| val_err(format!("invalid template: {err}")))?;
                let deps = compiled.referenced_columns().iter().cloned().collect();
                (deps, true)
            }
            ColumnAction::Algebraic => {
                let Some(raw) = params.and_then(|p| p.expression.as_deref()) else {
                    return Ok(());
                };
                let compiled = unbak_policy::CompiledAlgebraicExpr::parse(raw)
                    .map_err(|err| val_err(format!("invalid algebraic expression: {err}")))?;
                (compiled.referenced_columns_ordered().to_vec(), false)
            }
            _ => return Ok(()),
        };

        for dep in deps {
            if dep == target_col {
                let self_ref = if wrap_self_ref {
                    format!("{{{{ {dep} }}}}")
                } else {
                    dep
                };
                return Err(val_err(format!("cannot reference itself (`{self_ref}`)")));
            }
            let Some((dep_label, dep_action)) = col_info.get(dep.as_str()).copied() else {
                return Err(val_err(format!(
                    "references unknown or unlisted sibling column `{dep}`"
                )));
            };
            if dep_action == ColumnAction::Drop {
                return Err(val_err(format!(
                    "cannot reference dropped sibling column `{dep}`"
                )));
            }
            let dep_params = table
                .columns
                .iter()
                .find(|c| c.column.trim() == dep)
                .and_then(|c| c.transform_params.as_ref());
            if environment == PolicyEnvironment::LowerEnv
                && let Some(label) = dep_label
                && is_lower_env_action_forbidden_with_params(label, dep_action, dep_params)
            {
                return Err(val_err(format!(
                    "cannot reference sibling column `{dep}` ({}) with unsafe lower-env action `{}`",
                    label.as_str(),
                    dep_action.as_str()
                )));
            }
            deps_by_col
                .entry(target_col.to_owned())
                .or_default()
                .insert(dep);
        }
        Ok(())
    };

    for col in &table.columns {
        let params = col.transform_params.as_ref();
        check_rule(col.action, params, &col.column, "column")?;
    }

    for row_rule in &table.rows {
        for (col_name, ov) in &row_rule.column_overrides {
            let (act, params) = (ov.action(), ov.transform_params());
            check_rule(act, params, col_name, "row rule override")?;
        }
    }

    if deps_by_col.is_empty() {
        return Ok(());
    }

    // Kahn's topological cycle check over all columns participating in template dependencies.
    let mut nodes: BTreeSet<&str> = BTreeSet::new();
    for (col, deps) in &deps_by_col {
        nodes.insert(col.as_str());
        for d in deps {
            nodes.insert(d.as_str());
        }
    }
    let mut in_degree: BTreeMap<&str, usize> = nodes.iter().map(|&n| (n, 0)).collect();
    let mut dependents: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (col, deps) in &deps_by_col {
        for d in deps {
            *in_degree.entry(col.as_str()).or_insert(0) += 1;
            dependents.entry(d.as_str()).or_default().push(col.as_str());
        }
    }
    let mut ready: BTreeSet<&str> = in_degree
        .iter()
        .filter_map(|(&n, &deg)| (deg == 0).then_some(n))
        .collect();
    let mut visited = 0_usize;
    while let Some(node) = ready.pop_first() {
        visited += 1;
        if let Some(children) = dependents.get(node) {
            for &child in children {
                if let Some(deg) = in_degree.get_mut(child) {
                    *deg -= 1;
                    if *deg == 0 {
                        ready.insert(child);
                    }
                }
            }
        }
    }
    if visited < nodes.len() {
        let cycle_cols = find_store_template_cycle(&deps_by_col, &in_degree);
        return Err(ServerError::Validation(format!(
            "table `{table_key}` has a cyclic template column dependency involving: {}",
            cycle_cols.join(" -> ")
        )));
    }
    Ok(())
}

/// Validate `event_timestamps` sequence groups, unique `sequence_order` values, and `partition_by`
/// sibling column rules (including `lower-env` sensitivity guardrails) for `table`.
fn validate_table_geo_groups(
    table: &crate::models::PolicyTableRule,
    table_key: &str,
) -> Result<()> {
    type GeoColInfo<'a> = (
        &'a crate::models::PolicyColumnRule,
        f64,
        usize,
        bool,
        Option<&'a str>,
        Option<&'a str>,
        bool,
    );
    struct GeoGroupPair<'a> {
        lat: Option<GeoColInfo<'a>>,
        lon: Option<GeoColInfo<'a>>,
    }

    let mut groups: BTreeMap<String, GeoGroupPair<'_>> = BTreeMap::new();
    for col in &table.columns {
        if col.action != ColumnAction::Geo {
            continue;
        }
        let Some(params) = col.transform_params.as_ref() else {
            return Err(ServerError::Validation(format!(
                "column `{table_key}.{}` `geo` requires `transform_params` with `role` and `geo_group`",
                col.column
            )));
        };
        let Some(role) = params.role else {
            return Err(ServerError::Validation(format!(
                "column `{table_key}.{}` `geo` requires `role` (`latitude` or `longitude`)",
                col.column
            )));
        };
        let Some(raw_group) = params.geo_group.as_deref() else {
            return Err(ServerError::Validation(format!(
                "column `{table_key}.{}` `geo` requires `geo_group`",
                col.column
            )));
        };
        let group = unbak_policy::validate_geo_group(raw_group).map_err(|reason| {
            ServerError::Validation(format!("column `{table_key}.{}` {reason}", col.column))
        })?;
        let grid_size_km = params.grid_size_km.map_or(
            unbak_policy::DEFAULT_GEO_GRID_SIZE_KM,
            unbak_policy::FiniteF64::get,
        );
        let min_cell_count = params
            .min_cell_count
            .unwrap_or(unbak_policy::DEFAULT_GEO_MIN_CELL_COUNT);
        let consistent = params.consistent.unwrap_or(false);
        let key_name = col
            .key_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let consistent_with = params
            .consistent_with
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let preserve_nulls = params.preserve_nulls.unwrap_or(true);

        let entry = groups.entry(group.clone()).or_insert(GeoGroupPair {
            lat: None,
            lon: None,
        });
        let slot = match role {
            unbak_policy::GeoRole::Latitude => &mut entry.lat,
            unbak_policy::GeoRole::Longitude => &mut entry.lon,
        };
        if let Some((prev_col, ..)) = slot {
            return Err(ServerError::Validation(format!(
                "table `{table_key}` geo_group `{group}` has duplicate `{}` columns `{}` and `{}`",
                role.as_str(),
                prev_col.column,
                col.column
            )));
        }
        *slot = Some((
            col,
            grid_size_km,
            min_cell_count,
            consistent,
            key_name,
            consistent_with,
            preserve_nulls,
        ));
    }

    for (group, pair) in groups {
        match (pair.lat, pair.lon) {
            (
                Some((lat_col, lat_grid, lat_min, lat_cons, lat_key, lat_cw, lat_nulls)),
                Some((lon_col, lon_grid, lon_min, lon_cons, lon_key, lon_cw, lon_nulls)),
            ) => {
                if (lat_grid - lon_grid).abs() > f64::EPSILON
                    || lat_min != lon_min
                    || lat_cons != lon_cons
                    || lat_key != lon_key
                    || lat_cw != lon_cw
                    || lat_nulls != lon_nulls
                {
                    return Err(ServerError::Validation(format!(
                        "table `{table_key}` geo_group `{group}` paired columns `{}` and `{}` must have identical `grid_size_km`, `min_cell_count`, `consistent`, `key_name`, `consistent_with`, and `preserve_nulls`",
                        lat_col.column, lon_col.column
                    )));
                }
            }
            (Some((lat_col, ..)), None) => {
                return Err(ServerError::Validation(format!(
                    "table `{table_key}` geo_group `{group}` has `latitude` column `{}` without a paired `longitude` column",
                    lat_col.column
                )));
            }
            (None, Some((lon_col, ..))) => {
                return Err(ServerError::Validation(format!(
                    "table `{table_key}` geo_group `{group}` has `longitude` column `{}` without a paired `latitude` column",
                    lon_col.column
                )));
            }
            (None, None) => {}
        }
    }

    Ok(())
}

fn validate_table_event_timestamps(
    table: &crate::models::PolicyTableRule,
    table_key: &str,
    col_info: &BTreeMap<&str, (Option<ClassificationLabel>, ColumnAction)>,
    environment: PolicyEnvironment,
) -> Result<()> {
    let mut seq_orders: BTreeMap<String, BTreeMap<u16, &str>> = BTreeMap::new();
    for col in &table.columns {
        if col.action != ColumnAction::EventTimestamps {
            continue;
        }
        let Some(params) = col.transform_params.as_ref() else {
            continue;
        };
        if let (Some(raw_group), Some(order)) =
            (params.sequence_group.as_deref(), params.sequence_order)
        {
            let group = unbak_policy::validate_sequence_group(raw_group).map_err(|reason| {
                ServerError::Validation(format!("column `{table_key}.{}` {reason}", col.column))
            })?;
            let orders = seq_orders.entry(group.clone()).or_default();
            if let Some(prev_col) = orders.insert(order, col.column.as_str()) {
                return Err(ServerError::Validation(format!(
                    "table `{table_key}` sequence_group `{group}` has duplicate sequence_order {order} on columns `{prev_col}` and `{}`",
                    col.column
                )));
            }
        }
        if let Some(part_cols) = params.partition_by.as_ref() {
            for raw_part in part_cols {
                let part = raw_part.trim();
                if part == col.column {
                    return Err(ServerError::Validation(format!(
                        "column `{table_key}.{}` `partition_by` cannot reference itself",
                        col.column
                    )));
                }
                let Some((part_label, part_action)) = col_info.get(part).copied() else {
                    return Err(ServerError::Validation(format!(
                        "column `{table_key}.{}` `partition_by` references unknown or unlisted sibling column `{part}`",
                        col.column
                    )));
                };
                if !matches!(part_action, ColumnAction::Keep | ColumnAction::Categorical) {
                    return Err(ServerError::Validation(format!(
                        "column `{table_key}.{}` `partition_by` sibling column `{part}` must use `keep` or `categorical` (got `{}`)",
                        col.column,
                        part_action.as_str()
                    )));
                }
                if environment == PolicyEnvironment::LowerEnv
                    && let Some(label) = part_label
                    && matches!(
                        label,
                        ClassificationLabel::PhiDirect
                            | ClassificationLabel::FreeTextPossiblePhi
                            | ClassificationLabel::Secret
                    )
                {
                    return Err(ServerError::Validation(format!(
                        "lower-env policy forbids `event_timestamps` column `{table_key}.{}` from partitioning by {} column `{part}`",
                        col.column,
                        label.as_str()
                    )));
                }
            }
        }
    }
    Ok(())
}

/// Extract a deterministic elementary cycle path via DFS over nodes with remaining
/// `in_degree > 0`, excluding downstream nodes that are merely blocked by the cycle.
fn find_store_template_cycle<'a>(
    deps_by_col: &'a BTreeMap<String, BTreeSet<String>>,
    in_degree: &BTreeMap<&'a str, usize>,
) -> Vec<&'a str> {
    fn dfs<'a>(
        node: &'a str,
        deps_by_col: &'a BTreeMap<String, BTreeSet<String>>,
        state: &mut BTreeMap<&'a str, u8>,
        stack: &mut Vec<&'a str>,
    ) -> Option<Vec<&'a str>> {
        state.insert(node, 1);
        stack.push(node);
        if let Some(deps) = deps_by_col.get(node) {
            for dep in deps {
                let dep_str = dep.as_str();
                match state.get(dep_str).copied().unwrap_or(0) {
                    1 => {
                        if let Some(pos) = stack.iter().position(|&x| x == dep_str) {
                            let mut cycle = stack[pos..].to_vec();
                            cycle.push(dep_str);
                            return Some(cycle);
                        }
                    }
                    0 => {
                        if let Some(cycle) = dfs(dep_str, deps_by_col, state, stack) {
                            return Some(cycle);
                        }
                    }
                    _ => {}
                }
            }
        }
        stack.pop();
        state.insert(node, 2);
        None
    }

    let mut state: BTreeMap<&'a str, u8> = BTreeMap::new();
    let mut stack: Vec<&'a str> = Vec::new();
    for (&node, &deg) in in_degree {
        if deg == 0 || state.get(node).copied().unwrap_or(0) != 0 {
            continue;
        }
        if let Some(cycle) = dfs(node, deps_by_col, &mut state, &mut stack) {
            return cycle;
        }
    }
    in_degree
        .iter()
        .filter_map(|(&n, &deg)| (deg > 0).then_some(n))
        .collect()
}

/// Validate typed [`TransformParams`] against `action` and compiler/lower-env bounds.
///
/// # Errors
/// Returns [`ServerError::Validation`] if any field does not belong to `action` or violates
/// `unbak-policy` compiler bounds (such as `keep_last > 4` on `phi.direct` /
/// `free_text_possible_phi` in `lower-env`, `keep_last > 8` globally, `max_days < 1`,
/// `bucket < 2`, invalid `mask_char`, or invalid `target_type` decimal/binary bounds).
pub fn validate_transform_params(
    action: ColumnAction,
    params: &TransformParams,
    environment: Option<PolicyEnvironment>,
    effective_label: Option<ClassificationLabel>,
    target_desc: &str,
) -> Result<()> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum ParamGroup {
        Redact,
        Tokenize,
        IntegerKey,
        Fake,
        DateShift,
        Generalize,
        Cast,
        SemiStructured,
        CsvMask,
        CharacterScramble,
        CharacterSubstitution,
        RegexMask,
        FindAndReplace,
        Noise,
        Constant,
        Categorical,
        CustomCategorical,
        SequentialInteger,
        RandomNumber,
        RandomBoolean,
        RandomTimestamp,
        Template,
        Algebraic,
        CrossTableSum,
        Continuous,
        EventTimestamps,
        Geo,
        ArrayMap,
    }

    let allowed_group = match action {
        ColumnAction::Keep | ColumnAction::Drop | ColumnAction::Null => None,
        ColumnAction::Redact => Some(ParamGroup::Redact),
        ColumnAction::Tokenize => Some(ParamGroup::Tokenize),
        ColumnAction::IntegerKey => Some(ParamGroup::IntegerKey),
        ColumnAction::Fake => Some(ParamGroup::Fake),
        ColumnAction::DateShift => Some(ParamGroup::DateShift),
        ColumnAction::Generalize => Some(ParamGroup::Generalize),
        ColumnAction::Cast => Some(ParamGroup::Cast),
        ColumnAction::JsonMask | ColumnAction::XmlMask | ColumnAction::HtmlMask => {
            Some(ParamGroup::SemiStructured)
        }
        ColumnAction::CsvMask => Some(ParamGroup::CsvMask),
        ColumnAction::CharacterScramble => Some(ParamGroup::CharacterScramble),
        ColumnAction::CharacterSubstitution => Some(ParamGroup::CharacterSubstitution),
        ColumnAction::RegexMask => Some(ParamGroup::RegexMask),
        ColumnAction::FindAndReplace => Some(ParamGroup::FindAndReplace),
        ColumnAction::Noise => Some(ParamGroup::Noise),
        ColumnAction::Constant => Some(ParamGroup::Constant),
        ColumnAction::Categorical => Some(ParamGroup::Categorical),
        ColumnAction::CustomCategorical => Some(ParamGroup::CustomCategorical),
        ColumnAction::SequentialInteger => Some(ParamGroup::SequentialInteger),
        ColumnAction::RandomNumber => Some(ParamGroup::RandomNumber),
        ColumnAction::RandomBoolean => Some(ParamGroup::RandomBoolean),
        ColumnAction::RandomTimestamp => Some(ParamGroup::RandomTimestamp),
        ColumnAction::Template => Some(ParamGroup::Template),
        ColumnAction::Algebraic => Some(ParamGroup::Algebraic),
        ColumnAction::CrossTableSum => Some(ParamGroup::CrossTableSum),
        ColumnAction::Continuous => Some(ParamGroup::Continuous),
        ColumnAction::EventTimestamps => Some(ParamGroup::EventTimestamps),
        ColumnAction::Geo => Some(ParamGroup::Geo),
        ColumnAction::ArrayMap => Some(ParamGroup::ArrayMap),
    };

    let link_group_disallowed = params.link_group.is_some()
        && !matches!(
            allowed_group,
            Some(ParamGroup::Fake | ParamGroup::Continuous)
        );
    let fake_field = match (
        params.kind.is_some(),
        link_group_disallowed,
        params.email_domain.is_some(),
    ) {
        (true, true, true) => Some("kind/link_group/email_domain"),
        (true, true, false) => Some("kind/link_group"),
        (true, false, true) => Some("kind/email_domain"),
        (true, false, false) => Some("kind"),
        (false, true, true) => Some("link_group/email_domain"),
        (false, true, false) => Some("link_group"),
        (false, false, true) => Some("email_domain"),
        (false, false, false) => None,
    };
    let set_groups: [(ParamGroup, Option<&'static str>); 25] = [
        (
            ParamGroup::Redact,
            (params.mask_char.is_some() || params.keep_last.is_some())
                .then_some("mask_char/keep_last"),
        ),
        (
            ParamGroup::Tokenize,
            params
                .format_preserving
                .is_some()
                .then_some("format_preserving"),
        ),
        (
            ParamGroup::IntegerKey,
            (params.min_int.is_some() || params.max_int.is_some()).then_some("min_int/max_int"),
        ),
        (ParamGroup::Fake, fake_field),
        (
            ParamGroup::DateShift,
            (params.max_days.is_some() || params.generalize_over_89.is_some())
                .then_some("max_days/generalize_over_89"),
        ),
        (
            ParamGroup::Generalize,
            params.mode.is_some().then_some("mode"),
        ),
        (
            ParamGroup::Cast,
            params.target_type.is_some().then_some("target_type"),
        ),
        (
            ParamGroup::SemiStructured,
            if params.path_rules.is_some() {
                Some(if allowed_group == Some(ParamGroup::CsvMask) {
                    "path_rules"
                } else {
                    "path_rules/on_parse_error"
                })
            } else if params.on_parse_error.is_some() && allowed_group != Some(ParamGroup::CsvMask)
            {
                Some("path_rules/on_parse_error")
            } else {
                None
            },
        ),
        (
            ParamGroup::CsvMask,
            (params.delimiter.is_some()
                || params.quote_char.is_some()
                || params.preserve_quotes.is_some()
                || params.index_rules.is_some()
                || params.default_rule.is_some())
            .then_some("delimiter/quote_char/preserve_quotes/index_rules/default_rule"),
        ),
        (
            ParamGroup::RegexMask,
            (params.regex_rules.is_some()
                || params.replace_all.is_some()
                || params.on_no_match.is_some())
            .then_some("regex_rules/replace_all/on_no_match"),
        ),
        (
            ParamGroup::FindAndReplace,
            (params.find.is_some() || params.replace.is_some() || params.use_regex.is_some())
                .then_some("find/replace/use_regex"),
        ),
        (
            ParamGroup::Noise,
            (params.noise_mode.is_some() || params.scale.is_some()).then_some("noise_mode/scale"),
        ),
        (
            ParamGroup::Constant,
            params.value.is_some().then_some("value"),
        ),
        (
            ParamGroup::Categorical,
            (params.max_categories.is_some()
                || params.dp_epsilon.is_some()
                || params.dp_min_category_count.is_some())
            .then_some("max_categories/dp_epsilon/dp_min_category_count"),
        ),
        (
            ParamGroup::CustomCategorical,
            params.values.is_some().then_some("values"),
        ),
        (
            ParamGroup::SequentialInteger,
            (params.start.is_some() || params.step.is_some()).then_some("start/step"),
        ),
        (
            ParamGroup::Template,
            (params.template.is_some() || params.on_null_reference.is_some())
                .then_some("template/on_null_reference"),
        ),
        (
            ParamGroup::Algebraic,
            (params.expression.is_some()
                || params.algebraic_on_null.is_some()
                || params.on_divide_by_zero.is_some())
            .then_some("expression/algebraic_on_null/on_divide_by_zero"),
        ),
        (
            ParamGroup::CrossTableSum,
            (params.child_table.is_some()
                || params.child_column.is_some()
                || params.child_key_columns.is_some()
                || params.parent_key_columns.is_some()
                || params.foreign_key_name.is_some()
                || params.on_empty_group.is_some())
            .then_some("child_table/child_column/key_columns/on_empty_group"),
        ),
        (
            ParamGroup::Continuous,
            (params.epsilon.is_some() || params.min_partition_size.is_some())
                .then_some("epsilon/min_partition_size"),
        ),
        (
            ParamGroup::EventTimestamps,
            (params.sequence_group.is_some() || params.sequence_order.is_some())
                .then_some("sequence_group/sequence_order"),
        ),
        (
            ParamGroup::Geo,
            (params.role.is_some()
                || params.geo_group.is_some()
                || params.grid_size_km.is_some()
                || params.min_cell_count.is_some())
            .then_some("role/geo_group/grid_size_km/min_cell_count"),
        ),
        (
            ParamGroup::RandomTimestamp,
            (params.start_timestamp.is_some() || params.end_timestamp.is_some())
                .then_some("start_timestamp/end_timestamp"),
        ),
        (
            ParamGroup::RandomBoolean,
            params.percent_true.is_some().then_some("percent_true"),
        ),
        (
            ParamGroup::ArrayMap,
            (params.element_rule.is_some()
                || params.preserve_null_elements.is_some()
                || params.on_element_error.is_some())
            .then_some("element_rule/preserve_null_elements/on_element_error"),
        ),
    ];

    let wrong_field = match allowed_group {
        None => (!params.is_empty()).then_some("transform_params"),
        Some(allowed) => set_groups
            .into_iter()
            .find_map(|(group, field)| if group != allowed { field } else { None })
            .or_else(|| {
                (params.preserve_case.is_some()
                    && !matches!(
                        allowed,
                        ParamGroup::CharacterScramble | ParamGroup::CharacterSubstitution
                    ))
                .then_some("preserve_case")
            })
            .or_else(|| {
                (params.differential_privacy.is_some()
                    && !matches!(allowed, ParamGroup::Categorical | ParamGroup::Continuous))
                .then_some("differential_privacy")
            })
            .or_else(|| {
                ((params.partition_by.is_some() || params.max_partitions.is_some())
                    && !matches!(
                        allowed,
                        ParamGroup::Categorical
                            | ParamGroup::Continuous
                            | ParamGroup::EventTimestamps
                    ))
                .then_some("partition_by/max_partitions")
            })
            .or_else(|| {
                ((params.min.is_some() || params.max.is_some())
                    && !matches!(
                        allowed,
                        ParamGroup::Noise | ParamGroup::RandomNumber | ParamGroup::Continuous
                    ))
                .then_some("min/max")
            })
            .or_else(|| {
                (params.consistent.is_some()
                    && !matches!(
                        allowed,
                        ParamGroup::CharacterScramble
                            | ParamGroup::Noise
                            | ParamGroup::Categorical
                            | ParamGroup::CustomCategorical
                            | ParamGroup::RandomNumber
                            | ParamGroup::RandomBoolean
                            | ParamGroup::RandomTimestamp
                            | ParamGroup::Continuous
                            | ParamGroup::EventTimestamps
                            | ParamGroup::Geo
                    ))
                .then_some("consistent")
            })
            .or_else(|| {
                (params.consistent_with.is_some()
                    && !matches!(
                        allowed,
                        ParamGroup::CharacterScramble
                            | ParamGroup::Noise
                            | ParamGroup::Categorical
                            | ParamGroup::CustomCategorical
                            | ParamGroup::RandomNumber
                            | ParamGroup::RandomBoolean
                            | ParamGroup::RandomTimestamp
                            | ParamGroup::DateShift
                            | ParamGroup::Fake
                            | ParamGroup::Continuous
                            | ParamGroup::EventTimestamps
                            | ParamGroup::Geo
                    ))
                .then_some("consistent_with")
            })
            .or_else(|| {
                (params.preserve_nulls.is_some()
                    && !matches!(
                        allowed,
                        ParamGroup::Noise
                            | ParamGroup::Constant
                            | ParamGroup::SequentialInteger
                            | ParamGroup::RandomNumber
                            | ParamGroup::RandomBoolean
                            | ParamGroup::RandomTimestamp
                            | ParamGroup::Template
                            | ParamGroup::Continuous
                            | ParamGroup::Algebraic
                            | ParamGroup::CrossTableSum
                            | ParamGroup::EventTimestamps
                            | ParamGroup::Geo
                    ))
                .then_some("preserve_nulls")
            }),
    };

    if let Some(field) = wrong_field {
        return Err(ServerError::Validation(format!(
            "{target_desc} sets `{field}`, which is not valid for action `{}`",
            action.as_str()
        )));
    }

    if action == ColumnAction::IntegerKey {
        let eff_min = params.min_int.unwrap_or(1);
        if let Some(max_int) = params.max_int
            && eff_min > max_int
        {
            return Err(ServerError::Validation(format!(
                "{target_desc} `integer_key` requires `min_int` ({eff_min}) <= `max_int` ({max_int})"
            )));
        }
    }

    if action == ColumnAction::SequentialInteger
        && let Some(step) = params.step
        && step <= 0
    {
        return Err(ServerError::Validation(format!(
            "{target_desc} `sequential_integer` requires a strictly positive `step` (>= 1), got {step}"
        )));
    }

    if action == ColumnAction::RandomNumber {
        let (Some(min), Some(max)) = (params.min, params.max) else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `random_number` requires both `min` and `max` bounds"
            )));
        };
        if min.get() >= max.get() {
            return Err(ServerError::Validation(format!(
                "{target_desc} `random_number` requires `min` ({}) to be strictly less than `max` ({})",
                min.get(),
                max.get()
            )));
        }
    }

    if action == ColumnAction::RandomBoolean
        && let Some(percent_true) = params.percent_true
        && !(0.0..=100.0).contains(&percent_true.get())
    {
        return Err(ServerError::Validation(format!(
            "{target_desc} `random_boolean` requires `percent_true` in 0.0..=100.0 (got {})",
            percent_true.get()
        )));
    }

    if action == ColumnAction::RandomTimestamp {
        let (Some(start_ts), Some(end_ts)) = (
            params.start_timestamp.as_deref(),
            params.end_timestamp.as_deref(),
        ) else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `random_timestamp` requires both `start_timestamp` and `end_timestamp` bounds"
            )));
        };
        if let Err(reason) = unbak_policy::parse_temporal_bounds_any(start_ts, end_ts) {
            return Err(ServerError::Validation(format!(
                "{target_desc} `random_timestamp` {reason}"
            )));
        }
    }

    if action == ColumnAction::Noise {
        if let Some(scale) = params.scale
            && scale.get() <= 0.0
        {
            return Err(ServerError::Validation(format!(
                "{target_desc} `noise` requires a strictly positive `scale` (> 0.0); zero scale is a no-op"
            )));
        }
        if let (Some(min), Some(max)) = (params.min, params.max)
            && min.get() > max.get()
        {
            return Err(ServerError::Validation(format!(
                "{target_desc} `noise` `min` bound ({}) cannot exceed `max` bound ({})",
                min.get(),
                max.get()
            )));
        }
    }

    if let Some(mask_char) = params.mask_char.as_deref() {
        let mut chars = mask_char.chars();
        let valid = match (chars.next(), chars.next()) {
            (Some(c), None) => !c.is_control(),
            _ => false,
        };
        if !valid {
            return Err(ServerError::Validation(format!(
                "{target_desc} `mask_char` must be a single non-control character"
            )));
        }
    }

    if let Some(keep_last) = params.keep_last {
        if keep_last > MAX_REDACT_KEEP_LAST {
            return Err(ServerError::Validation(format!(
                "{target_desc} `redact` keep_last must be <= {MAX_REDACT_KEEP_LAST} (got {keep_last})"
            )));
        }
        if environment == Some(PolicyEnvironment::LowerEnv)
            && matches!(
                effective_label,
                Some(ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi)
            )
            && keep_last > MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST
        {
            return Err(ServerError::Validation(format!(
                "lower-env policy forbids `redact` with keep_last > {MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST} on {} {target_desc} (got {keep_last})",
                effective_label.map_or("phi", ClassificationLabel::as_str)
            )));
        }
    }

    if let Some(max_days) = params.max_days
        && max_days == 0
    {
        return Err(ServerError::Validation(format!(
            "{target_desc} `date_shift` requires max_days >= 1"
        )));
    }

    if let Some(GeneralizeMode::Bucket(width)) = params.mode
        && width < 2
    {
        return Err(ServerError::Validation(format!(
            "{target_desc} `generalize(bucket)` width must be at least 2 (got {width})"
        )));
    }

    if let Some(raw_col) = params.consistent_with.as_deref() {
        if raw_col.trim().is_empty() {
            return Err(ServerError::Validation(format!(
                "{target_desc} `consistent_with` must be a non-empty column name"
            )));
        }
        if matches!(
            action,
            ColumnAction::CharacterScramble
                | ColumnAction::Noise
                | ColumnAction::Categorical
                | ColumnAction::CustomCategorical
                | ColumnAction::RandomNumber
                | ColumnAction::RandomBoolean
                | ColumnAction::RandomTimestamp
                | ColumnAction::Continuous
                | ColumnAction::EventTimestamps
                | ColumnAction::Geo
        ) && params.consistent != Some(true)
        {
            return Err(ServerError::Validation(format!(
                "{target_desc} `consistent_with` requires `consistent: true` for `{}`",
                action.as_str()
            )));
        }
    }

    if let Some(raw_group) = params.link_group.as_deref()
        && let Err(reason) = unbak_policy::validate_link_group(raw_group)
    {
        return Err(ServerError::Validation(format!("{target_desc} {reason}")));
    }

    if let Some(raw_domain) = params.email_domain.as_deref() {
        if !matches!(params.kind, Some(FakeKind::Email | FakeKind::UniqueEmail)) {
            return Err(ServerError::Validation(format!(
                "{target_desc} `email_domain` requires `fake` kind `email` or `unique_email`"
            )));
        }
        if let Err(reason) = unbak_policy::validate_email_domain(raw_domain) {
            return Err(ServerError::Validation(format!("{target_desc} {reason}")));
        }
    }

    match (params.sequence_group.as_deref(), params.sequence_order) {
        (Some(raw_group), Some(order)) => {
            if let Err(reason) = unbak_policy::validate_sequence_group(raw_group) {
                return Err(ServerError::Validation(format!("{target_desc} {reason}")));
            }
            if order == 0 {
                return Err(ServerError::Validation(format!(
                    "{target_desc} `event_timestamps` requires `sequence_order` >= 1 (got 0)"
                )));
            }
        }
        (Some(raw_group), None) => {
            if let Err(reason) = unbak_policy::validate_sequence_group(raw_group) {
                return Err(ServerError::Validation(format!("{target_desc} {reason}")));
            }
            return Err(ServerError::Validation(format!(
                "{target_desc} `event_timestamps` sets `sequence_group` without `sequence_order` (>= 1)"
            )));
        }
        (None, Some(_)) => {
            return Err(ServerError::Validation(format!(
                "{target_desc} `event_timestamps` sets `sequence_order` without `sequence_group`"
            )));
        }
        (None, None) => {}
    }

    if action == ColumnAction::Geo {
        if params.role.is_none() {
            return Err(ServerError::Validation(format!(
                "{target_desc} `geo` requires `role` (`latitude` or `longitude`)"
            )));
        }
        let Some(raw_group) = params.geo_group.as_deref() else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `geo` requires `geo_group`"
            )));
        };
        if let Err(reason) = unbak_policy::validate_geo_group(raw_group) {
            return Err(ServerError::Validation(format!("{target_desc} {reason}")));
        }
        if let Some(grid_size) = params.grid_size_km {
            let v = grid_size.get();
            if !(unbak_policy::MIN_GEO_GRID_SIZE_KM..=unbak_policy::MAX_GEO_GRID_SIZE_KM)
                .contains(&v)
            {
                return Err(ServerError::Validation(format!(
                    "{target_desc} `geo` `grid_size_km` must be between {} and {} km (got {v})",
                    unbak_policy::MIN_GEO_GRID_SIZE_KM,
                    unbak_policy::MAX_GEO_GRID_SIZE_KM
                )));
            }
        }
        if let Some(min_count) = params.min_cell_count
            && !(1..=unbak_policy::MAX_GEO_MIN_CELL_COUNT).contains(&min_count)
        {
            return Err(ServerError::Validation(format!(
                "{target_desc} `geo` `min_cell_count` must be between 1 and {} (got {min_count})",
                unbak_policy::MAX_GEO_MIN_CELL_COUNT
            )));
        }
    }

    if action == ColumnAction::ArrayMap {
        let Some(elem) = params.element_rule.as_deref() else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `array_map` requires `element_rule`"
            )));
        };
        if elem.action == ColumnAction::ArrayMap {
            return Err(ServerError::Validation(format!(
                "{target_desc} cannot nest `array_map` inside `array_map`"
            )));
        }
        if matches!(
            elem.action,
            ColumnAction::Drop
                | ColumnAction::Categorical
                | ColumnAction::Continuous
                | ColumnAction::Template
                | ColumnAction::Algebraic
                | ColumnAction::CrossTableSum
                | ColumnAction::EventTimestamps
                | ColumnAction::Geo
                | ColumnAction::SequentialInteger
        ) {
            return Err(ServerError::Validation(format!(
                "{target_desc} `{}` is not supported as `element_rule` inside `array_map`",
                elem.action.as_str()
            )));
        }
        let elem_desc = format!("{target_desc} element_rule");
        validate_required_key_name(&elem_desc, elem.action, elem.key_name.as_deref())?;
        if let Some(raw_key) = elem.key_name.as_deref() {
            let trimmed = raw_key.trim();
            if !trimmed.is_empty() {
                if trimmed.len() > MAX_TRANSFORM_PRESET_KEY_NAME_LEN {
                    return Err(ServerError::Validation(format!(
                        "{elem_desc} `key_name` exceeds maximum of {MAX_TRANSFORM_PRESET_KEY_NAME_LEN} bytes"
                    )));
                }
                if !action_supports_key_name_with_params(
                    elem.action,
                    elem.transform_params.as_deref(),
                ) {
                    return Err(ServerError::Validation(format!(
                        "{elem_desc} action `{}` does not accept `key_name`",
                        elem.action.as_str()
                    )));
                }
            }
        }
        if let Some(elem_params) = elem.transform_params.as_deref() {
            validate_transform_params(
                elem.action,
                elem_params,
                environment,
                effective_label,
                &elem_desc,
            )?;
        } else if matches!(
            elem.action,
            ColumnAction::JsonMask
                | ColumnAction::XmlMask
                | ColumnAction::HtmlMask
                | ColumnAction::CsvMask
                | ColumnAction::RegexMask
                | ColumnAction::FindAndReplace
                | ColumnAction::CustomCategorical
                | ColumnAction::RandomNumber
                | ColumnAction::RandomTimestamp
        ) {
            return Err(ServerError::Validation(format!(
                "{elem_desc} action `{}` requires `transform_params`",
                elem.action.as_str()
            )));
        }
        if environment == Some(PolicyEnvironment::LowerEnv)
            && let Some(label) = effective_label
        {
            let on_err = params
                .on_element_error
                .unwrap_or(unbak_policy::ParseErrorFallback::Null);
            let fallback_forbidden = match label {
                ClassificationLabel::PhiDirect => on_err == unbak_policy::ParseErrorFallback::Keep,
                ClassificationLabel::Secret | ClassificationLabel::FreeTextPossiblePhi => matches!(
                    on_err,
                    unbak_policy::ParseErrorFallback::Keep
                        | unbak_policy::ParseErrorFallback::Redact
                ),
                _ => false,
            };
            if fallback_forbidden {
                return Err(ServerError::Validation(format!(
                    "lower-env policy forbids `on_element_error: {}` in `array_map` on {} {target_desc}",
                    on_err.as_str(),
                    label.as_str()
                )));
            }
            if is_lower_env_action_forbidden_with_params(
                label,
                elem.action,
                elem.transform_params.as_deref(),
            ) {
                return Err(ServerError::Validation(format!(
                    "lower-env policy forbids `{}` element_rule in `array_map` on {} {target_desc}",
                    elem.action.as_str(),
                    label.as_str()
                )));
            }
        }
    }

    if let Some(target_type) = params.target_type.as_ref()
        && let Err(reason) = target_type.to_logical_type()
    {
        return Err(ServerError::Validation(format!(
            "{target_desc} invalid `cast` target_type: {reason}"
        )));
    }

    if let Err(reason) = unbak_policy::validate_max_categories(params.max_categories) {
        return Err(ServerError::Validation(format!("{target_desc} {reason}")));
    }

    if let Err(reason) = unbak_policy::validate_max_partitions(params.max_partitions) {
        return Err(ServerError::Validation(format!("{target_desc} {reason}")));
    }

    if action == ColumnAction::Continuous {
        if let (Some(min), Some(max)) = (params.min, params.max)
            && min.get() >= max.get()
        {
            return Err(ServerError::Validation(format!(
                "{target_desc} `continuous` requires `min` ({}) to be strictly less than `max` ({})",
                min.get(),
                max.get()
            )));
        }
        if let Err(reason) = unbak_policy::validate_continuous_dp_params(
            params.differential_privacy.unwrap_or(false),
            params.epsilon.map(unbak_policy::FiniteF64::get),
            params.min_partition_size,
            params.min.map(unbak_policy::FiniteF64::get),
            params.max.map(unbak_policy::FiniteF64::get),
        ) {
            return Err(ServerError::Validation(format!("{target_desc} {reason}")));
        }
    } else if action == ColumnAction::Categorical
        && let Err(reason) = unbak_policy::validate_categorical_dp(
            params.differential_privacy.unwrap_or(false),
            params.dp_epsilon,
            params.dp_min_category_count,
        )
    {
        return Err(ServerError::Validation(format!("{target_desc} {reason}")));
    }

    if let Some(partition_cols) = params.partition_by.as_ref() {
        let mut seen = BTreeSet::new();
        for raw_col in partition_cols {
            let trimmed = raw_col.trim();
            if trimmed.is_empty() {
                return Err(ServerError::Validation(format!(
                    "{target_desc} `partition_by` cannot contain empty column names"
                )));
            }
            if !seen.insert(trimmed) {
                return Err(ServerError::Validation(format!(
                    "{target_desc} `partition_by` contains duplicate column `{trimmed}`"
                )));
            }
        }
    }

    if action == ColumnAction::CustomCategorical {
        let Some(values) = params.values.as_ref() else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `custom_categorical` requires `values` with at least one category value"
            )));
        };
        if let Err(reason) = unbak_policy::validate_custom_categories(values) {
            return Err(ServerError::Validation(format!("{target_desc} {reason}")));
        }
    } else if let Some(values) = params.values.as_ref()
        && let Err(reason) = unbak_policy::validate_custom_categories(values)
    {
        return Err(ServerError::Validation(format!("{target_desc} {reason}")));
    }

    if action == ColumnAction::Template {
        let Some(raw_template) = params.template.as_deref() else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `template` requires a non-empty `template` expression"
            )));
        };
        if let Err(err) = unbak_policy::template::CompiledTemplate::parse(raw_template) {
            return Err(ServerError::Validation(format!(
                "{target_desc} invalid template: {err}"
            )));
        }
    }

    if action == ColumnAction::Algebraic {
        let Some(raw_expr) = params.expression.as_deref() else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `algebraic` requires a non-empty `expression`"
            )));
        };
        if let Err(err) = unbak_policy::CompiledAlgebraicExpr::parse(raw_expr) {
            return Err(ServerError::Validation(format!(
                "{target_desc} invalid algebraic expression: {err}"
            )));
        }
    }

    if action == ColumnAction::CrossTableSum {
        let child_table = params.child_table.as_deref().map(str::trim).unwrap_or("");
        if child_table.is_empty() {
            return Err(ServerError::Validation(format!(
                "{target_desc} `cross_table_sum` requires a non-empty `child_table`"
            )));
        }
        let child_column = params.child_column.as_deref().map(str::trim).unwrap_or("");
        if child_column.is_empty() {
            return Err(ServerError::Validation(format!(
                "{target_desc} `cross_table_sum` requires a non-empty `child_column`"
            )));
        }
        match (
            params.child_key_columns.as_ref(),
            params.parent_key_columns.as_ref(),
        ) {
            (Some(ck), Some(pk)) => {
                if ck.is_empty() || ck.len() != pk.len() {
                    return Err(ServerError::Validation(format!(
                        "{target_desc} `child_key_columns` and `parent_key_columns` must be non-empty and have matching lengths"
                    )));
                }
            }
            (Some(_), None) | (None, Some(_)) => {
                return Err(ServerError::Validation(format!(
                    "{target_desc} `child_key_columns` and `parent_key_columns` must both be set or both omitted"
                )));
            }
            (None, None) => {}
        }
    }

    if let Some(format) = semi_structured_format(action) {
        let Some(path_rules) = params.path_rules.as_ref() else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `{}` requires `path_rules` with at least one path rule",
                action.as_str()
            )));
        };
        validate_semi_structured_path_rules_bounds(format, path_rules.len())
            .map_err(|err| map_semi_structured_validation_error(err, action, target_desc))?;

        let fallback = params.on_parse_error.unwrap_or_default();
        if environment == Some(PolicyEnvironment::LowerEnv)
            && let Some(label) = effective_label
        {
            validate_lower_env_parse_error_fallback(label, fallback)
                .map_err(|err| map_semi_structured_validation_error(err, action, target_desc))?;
        }

        for (idx, sub) in path_rules.iter().enumerate() {
            let sub_desc = format!("{target_desc} path_rules[{idx}]");
            let leaf = semi_structured_leaf_action(sub.action, None);
            validate_semi_structured_path_entry(format, idx, &sub.path, leaf)
                .map_err(|err| map_semi_structured_validation_error(err, action, target_desc))?;

            validate_composite_leaf_rule(
                CompositeLeafRule {
                    action: sub.action,
                    key_name: sub.key_name.as_deref(),
                    transform_params: sub.transform_params.as_deref(),
                    sub_desc: &sub_desc,
                },
                environment,
                effective_label,
                true,
                |label| {
                    validate_lower_env_semi_structured_sub_rule(label, idx, leaf).map_err(|err| {
                        map_semi_structured_validation_error(err, action, target_desc)
                    })
                },
            )?;
        }
    }

    if action == ColumnAction::CsvMask {
        validate_csv_mask_params(params, environment, effective_label, target_desc)?;
    }

    if action == ColumnAction::RegexMask {
        let Some(regex_rules) = params.regex_rules.as_ref() else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `regex_mask` requires `regex_rules` with at least one regex rule"
            )));
        };
        validate_regex_rules_bounds(regex_rules.len())
            .map_err(|err| map_regex_mask_validation_error(err, target_desc))?;

        let fallback = params.on_no_match.unwrap_or_default();
        if environment == Some(PolicyEnvironment::LowerEnv)
            && let Some(label) = effective_label
        {
            validate_lower_env_no_match_fallback(label, fallback)
                .map_err(|err| map_regex_mask_validation_error(err, target_desc))?;
        }

        for (rule_idx, rule) in regex_rules.iter().enumerate() {
            let (_compiled, group_indices) =
                compile_and_inspect_regex_pattern(rule_idx, &rule.pattern)
                    .map_err(|err| map_regex_mask_validation_error(err, target_desc))?;
            if rule.groups.len() != group_indices.len() {
                return Err(map_regex_mask_validation_error(
                    RegexMaskValidationError::CaptureGroupCountMismatch {
                        index: rule_idx,
                        expected: group_indices.len(),
                        actual: rule.groups.len(),
                    },
                    target_desc,
                ));
            }
            for (group_idx, group) in rule.groups.iter().enumerate() {
                let sub_desc = format!("{target_desc} regex_rules[{rule_idx}].groups[{group_idx}]");
                let leaf = semi_structured_leaf_action(group.action, None);
                validate_regex_group_leaf_action(rule_idx, group_idx, leaf)
                    .map_err(|err| map_regex_mask_validation_error(err, target_desc))?;

                validate_composite_leaf_rule(
                    CompositeLeafRule {
                        action: group.action,
                        key_name: group.key_name.as_deref(),
                        transform_params: group.transform_params.as_deref(),
                        sub_desc: &sub_desc,
                    },
                    environment,
                    effective_label,
                    true,
                    |label| {
                        validate_lower_env_regex_sub_rule(label, rule_idx, group_idx, leaf)
                            .map_err(|err| map_regex_mask_validation_error(err, target_desc))
                    },
                )?;
            }
        }
    }

    if action == ColumnAction::FindAndReplace {
        let Some(find) = params.find.as_deref() else {
            return Err(ServerError::Validation(format!(
                "{target_desc} `find_and_replace` requires non-empty `find`"
            )));
        };
        let use_regex = params.use_regex.unwrap_or(false);
        unbak_policy::validate_find_and_replace_params(
            find,
            params.replace.as_deref().unwrap_or(""),
            use_regex,
        )
        .map_err(|reason| ServerError::Validation(format!("{target_desc} {reason}")))?;
    }

    Ok(())
}

struct CompositeLeafRule<'a> {
    action: ColumnAction,
    key_name: Option<&'a str>,
    transform_params: Option<&'a TransformParams>,
    sub_desc: &'a str,
}

fn validate_composite_leaf_rule(
    rule: CompositeLeafRule<'_>,
    environment: Option<PolicyEnvironment>,
    effective_label: Option<ClassificationLabel>,
    require_find_and_replace_params: bool,
    validate_lower_env: impl FnOnce(ClassificationLabel) -> Result<()>,
) -> Result<()> {
    let CompositeLeafRule {
        action,
        key_name,
        transform_params,
        sub_desc,
    } = rule;

    validate_required_key_name(sub_desc, action, key_name)?;
    if let Some(key) = key_name {
        if !action_supports_key_name_with_params(action, transform_params) {
            return Err(unsupported_key_name_error(sub_desc, action));
        }
        if key.len() > MAX_TRANSFORM_PRESET_KEY_NAME_LEN {
            return Err(ServerError::Validation(format!(
                "{sub_desc} `key_name` exceeds maximum of {MAX_TRANSFORM_PRESET_KEY_NAME_LEN} bytes"
            )));
        }
    }

    if environment == Some(PolicyEnvironment::LowerEnv)
        && let Some(label) = effective_label
    {
        validate_lower_env(label)?;
    }

    if let Some(sub_params) = transform_params {
        validate_transform_params(action, sub_params, environment, effective_label, sub_desc)?;
    } else if action == ColumnAction::CustomCategorical {
        return Err(ServerError::Validation(format!(
            "{sub_desc} `custom_categorical` requires `transform_params.values` with at least one category value"
        )));
    } else if action == ColumnAction::RandomNumber {
        return Err(ServerError::Validation(format!(
            "{sub_desc} `random_number` requires `transform_params.min` and `transform_params.max` with min < max"
        )));
    } else if action == ColumnAction::RandomTimestamp {
        return Err(ServerError::Validation(format!(
            "{sub_desc} `random_timestamp` requires `transform_params.start_timestamp` and `transform_params.end_timestamp` with start_timestamp < end_timestamp"
        )));
    } else if require_find_and_replace_params && action == ColumnAction::FindAndReplace {
        return Err(ServerError::Validation(format!(
            "{sub_desc} `find_and_replace` requires non-empty `transform_params.find`"
        )));
    }

    Ok(())
}

fn validate_csv_mask_params(
    params: &TransformParams,
    environment: Option<PolicyEnvironment>,
    effective_label: Option<ClassificationLabel>,
    target_desc: &str,
) -> Result<()> {
    let delimiter = match params.delimiter.as_deref() {
        None => ',',
        Some(raw) => {
            let mut chars = raw.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => c,
                _ => {
                    return Err(map_semi_structured_validation_error(
                        SemiStructuredValidationError::InvalidCsvDelimiter,
                        ColumnAction::CsvMask,
                        target_desc,
                    ));
                }
            }
        }
    };
    let quote_char = match params.quote_char.as_deref() {
        None => Some('"'),
        Some("") => None,
        Some(raw) => {
            let mut chars = raw.chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => Some(c),
                _ => {
                    return Err(map_semi_structured_validation_error(
                        SemiStructuredValidationError::InvalidCsvQuoteChar,
                        ColumnAction::CsvMask,
                        target_desc,
                    ));
                }
            }
        }
    };
    validate_csv_mask_config(delimiter, quote_char).map_err(|err| {
        map_semi_structured_validation_error(err, ColumnAction::CsvMask, target_desc)
    })?;

    let index_rules = params.index_rules.as_deref().unwrap_or(&[]);
    validate_csv_index_rules_bounds(index_rules.len(), params.default_rule.is_some()).map_err(
        |err| map_semi_structured_validation_error(err, ColumnAction::CsvMask, target_desc),
    )?;

    let fallback = params.on_parse_error.unwrap_or_default();
    if environment == Some(PolicyEnvironment::LowerEnv)
        && let Some(label) = effective_label
    {
        validate_lower_env_parse_error_fallback(label, fallback).map_err(|err| {
            map_semi_structured_validation_error(err, ColumnAction::CsvMask, target_desc)
        })?;
    }

    for (pos, sub) in index_rules.iter().enumerate() {
        let sub_desc = format!("{target_desc} index_rules[{pos}]");
        let leaf = semi_structured_leaf_action(
            sub.action,
            sub.transform_params.as_deref().and_then(|p| p.keep_last),
        );
        validate_csv_index_entry(pos, sub.index, leaf).map_err(|err| {
            map_semi_structured_validation_error(err, ColumnAction::CsvMask, target_desc)
        })?;

        validate_composite_leaf_rule(
            CompositeLeafRule {
                action: sub.action,
                key_name: sub.key_name.as_deref(),
                transform_params: sub.transform_params.as_deref(),
                sub_desc: &sub_desc,
            },
            environment,
            effective_label,
            false,
            |label| {
                validate_lower_env_semi_structured_sub_rule(label, pos, leaf).map_err(|err| {
                    map_semi_structured_validation_error(err, ColumnAction::CsvMask, target_desc)
                })
            },
        )?;
    }

    if let Some(def) = params.default_rule.as_deref() {
        let def_desc = format!("{target_desc} default_rule");
        let leaf = semi_structured_leaf_action(
            def.action,
            def.transform_params.as_deref().and_then(|p| p.keep_last),
        );
        validate_csv_default_rule_action(leaf).map_err(|err| {
            map_semi_structured_validation_error(err, ColumnAction::CsvMask, target_desc)
        })?;

        validate_composite_leaf_rule(
            CompositeLeafRule {
                action: def.action,
                key_name: def.key_name.as_deref(),
                transform_params: def.transform_params.as_deref(),
                sub_desc: &def_desc,
            },
            environment,
            effective_label,
            false,
            |label| {
                if let Err(SemiStructuredValidationError::LowerEnvSubRuleForbidden {
                    label,
                    action: leaf_action,
                    ..
                }) = validate_lower_env_semi_structured_sub_rule(label, 0, leaf)
                {
                    return Err(map_semi_structured_validation_error(
                        SemiStructuredValidationError::LowerEnvDefaultRuleForbidden {
                            label,
                            action: leaf_action,
                        },
                        ColumnAction::CsvMask,
                        target_desc,
                    ));
                }
                Ok(())
            },
        )?;
    } else if environment == Some(PolicyEnvironment::LowerEnv)
        && let Some(label) = effective_label
        && let Err(SemiStructuredValidationError::LowerEnvSubRuleForbidden {
            label,
            action: leaf_action,
            ..
        }) =
            validate_lower_env_semi_structured_sub_rule(label, 0, SemiStructuredLeafAction::Keep)
    {
        return Err(map_semi_structured_validation_error(
            SemiStructuredValidationError::LowerEnvDefaultRuleForbidden {
                label,
                action: leaf_action,
            },
            ColumnAction::CsvMask,
            target_desc,
        ));
    }

    Ok(())
}

const fn semi_structured_format(action: ColumnAction) -> Option<SemiStructuredFormat> {
    match action {
        ColumnAction::JsonMask => Some(SemiStructuredFormat::Json),
        ColumnAction::XmlMask => Some(SemiStructuredFormat::Xml),
        ColumnAction::HtmlMask => Some(SemiStructuredFormat::Html),
        _ => None,
    }
}

const fn semi_structured_leaf_action(
    action: ColumnAction,
    keep_last: Option<usize>,
) -> SemiStructuredLeafAction {
    match action {
        ColumnAction::Keep => SemiStructuredLeafAction::Keep,
        ColumnAction::Drop => SemiStructuredLeafAction::Drop,
        ColumnAction::Null => SemiStructuredLeafAction::Null,
        ColumnAction::Redact => SemiStructuredLeafAction::Redact {
            keep_last: match keep_last {
                Some(n) => n,
                None => 0,
            },
        },
        ColumnAction::Tokenize => SemiStructuredLeafAction::Tokenize,
        ColumnAction::IntegerKey => SemiStructuredLeafAction::IntegerKey,
        ColumnAction::Fake => SemiStructuredLeafAction::Fake,
        ColumnAction::DateShift => SemiStructuredLeafAction::DateShift,
        ColumnAction::Generalize => SemiStructuredLeafAction::Generalize,
        ColumnAction::Cast => SemiStructuredLeafAction::Cast,
        ColumnAction::JsonMask => SemiStructuredLeafAction::JsonMask,
        ColumnAction::XmlMask => SemiStructuredLeafAction::XmlMask,
        ColumnAction::HtmlMask => SemiStructuredLeafAction::HtmlMask,
        ColumnAction::CsvMask => SemiStructuredLeafAction::CsvMask,
        ColumnAction::CharacterScramble => SemiStructuredLeafAction::CharacterScramble,
        ColumnAction::CharacterSubstitution => SemiStructuredLeafAction::CharacterSubstitution,
        ColumnAction::RegexMask => SemiStructuredLeafAction::RegexMask,
        ColumnAction::FindAndReplace => SemiStructuredLeafAction::FindAndReplace,
        ColumnAction::Noise => SemiStructuredLeafAction::Noise,
        ColumnAction::Constant => SemiStructuredLeafAction::Constant,
        ColumnAction::Categorical => SemiStructuredLeafAction::Categorical,
        ColumnAction::CustomCategorical => SemiStructuredLeafAction::CustomCategorical,
        ColumnAction::SequentialInteger => SemiStructuredLeafAction::SequentialInteger,
        ColumnAction::RandomNumber => SemiStructuredLeafAction::RandomNumber,
        ColumnAction::RandomBoolean => SemiStructuredLeafAction::RandomBoolean,
        ColumnAction::RandomTimestamp => SemiStructuredLeafAction::RandomTimestamp,
        ColumnAction::Template | ColumnAction::Algebraic | ColumnAction::CrossTableSum => {
            SemiStructuredLeafAction::Template
        }
        ColumnAction::Continuous => SemiStructuredLeafAction::Continuous,
        ColumnAction::EventTimestamps => SemiStructuredLeafAction::EventTimestamps,
        ColumnAction::Geo => SemiStructuredLeafAction::Geo,
        ColumnAction::ArrayMap => SemiStructuredLeafAction::ArrayMap,
    }
}

fn map_semi_structured_validation_error(
    err: SemiStructuredValidationError,
    action: ColumnAction,
    target_desc: &str,
) -> ServerError {
    let message = match err {
        SemiStructuredValidationError::EmptyPathRules { format } => {
            format!(
                "{target_desc} `{}` requires at least one entry in `path_rules`",
                format.rule_label()
            )
        }
        SemiStructuredValidationError::TooManyPathRules { format, count, max } => {
            format!(
                "{target_desc} `{}` exceeds maximum of {max} path rules (got {count})",
                format.rule_label()
            )
        }
        SemiStructuredValidationError::InvalidPath {
            format,
            index,
            reason,
        } => {
            format!(
                "{target_desc} path_rules[{index}] invalid {}: {reason}",
                format.path_kind()
            )
        }
        SemiStructuredValidationError::NestedMaskForbidden {
            outer_format,
            nested_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot nest `{}` inside `{}`",
                nested_format.rule_label(),
                outer_format.rule_label()
            )
        }
        SemiStructuredValidationError::NestedRegexMaskForbidden {
            outer_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot nest `regex_mask` inside `{}`",
                outer_format.rule_label()
            )
        }
        SemiStructuredValidationError::NestedCategoricalForbidden {
            outer_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot use `categorical` inside `{}`; use `custom_categorical` instead",
                outer_format.rule_label()
            )
        }
        SemiStructuredValidationError::NestedContinuousForbidden {
            outer_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot use `continuous` inside `{}`; use `noise` or `random_number` instead",
                outer_format.rule_label()
            )
        }
        SemiStructuredValidationError::LowerEnvParseErrorFallbackForbidden { label, fallback } => {
            format!(
                "lower-env policy forbids `on_parse_error: {}` for `{}` on {} {target_desc}",
                fallback.as_str(),
                action.as_str(),
                label.as_str()
            )
        }
        SemiStructuredValidationError::LowerEnvSubRuleForbidden {
            label,
            index,
            action: leaf_action,
        } => match (label, leaf_action) {
            (
                ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi,
                SemiStructuredLeafAction::Redact { keep_last },
            ) => {
                format!(
                    "lower-env policy forbids `redact` with keep_last > {MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST} on {} {target_desc} path_rules[{index}] (got {keep_last})",
                    label.as_str()
                )
            }
            _ => {
                format!(
                    "lower-env policy forbids `{}` sub-rule in `{}` on {} {target_desc} path_rules[{index}]",
                    leaf_action.as_str(),
                    action.as_str(),
                    label.as_str()
                )
            }
        },
        SemiStructuredValidationError::NestedTemplateForbidden {
            outer_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot use `template` inside `{}`",
                outer_format.rule_label()
            )
        }
        SemiStructuredValidationError::NestedArrayMapForbidden {
            outer_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot use `array_map` inside `{}`",
                outer_format.rule_label()
            )
        }
        SemiStructuredValidationError::LowerEnvDefaultRuleForbidden {
            label,
            action: leaf_action,
        } => {
            format!(
                "lower-env policy forbids `{}` default_rule in `{}` on {} {target_desc}",
                leaf_action.as_str(),
                action.as_str(),
                label.as_str()
            )
        }
        SemiStructuredValidationError::InvalidCsvDelimiter => {
            format!(
                "{target_desc} `csv_mask` delimiter must be a single non-control character (or tab `\\t`)"
            )
        }
        SemiStructuredValidationError::InvalidCsvQuoteChar => {
            format!(
                "{target_desc} `csv_mask` quote_char must be empty or a single non-control character"
            )
        }
        SemiStructuredValidationError::CsvDelimiterEqualsQuote => {
            format!("{target_desc} `csv_mask` delimiter and quote_char must be distinct characters")
        }
        SemiStructuredValidationError::EmptyCsvRules => {
            format!(
                "{target_desc} `csv_mask` requires at least one entry in `index_rules` or a `default_rule`"
            )
        }
        SemiStructuredValidationError::TooManyCsvIndexRules { count, max } => {
            format!("{target_desc} `csv_mask` exceeds maximum of {max} index rules (got {count})")
        }
        SemiStructuredValidationError::CsvFieldIndexOutOfBounds {
            rule_pos,
            field_index,
            max,
        } => {
            format!(
                "{target_desc} index_rules[{rule_pos}] field index {field_index} must be < {max}"
            )
        }
        SemiStructuredValidationError::NestedEventTimestampsForbidden {
            outer_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot use `event_timestamps` inside `{}`",
                outer_format.rule_label()
            )
        }
        SemiStructuredValidationError::NestedGeoForbidden {
            outer_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot use `geo` inside `{}`",
                outer_format.rule_label()
            )
        }
        SemiStructuredValidationError::NestedIntegerKeyForbidden {
            outer_format,
            index,
        } => {
            format!(
                "{target_desc} path_rules[{index}] cannot use `integer_key` inside `{}`",
                outer_format.rule_label()
            )
        }
    };
    ServerError::Validation(message)
}

fn map_regex_mask_validation_error(
    err: RegexMaskValidationError,
    target_desc: &str,
) -> ServerError {
    let message = match err {
        RegexMaskValidationError::EmptyRegexRules => {
            format!("{target_desc} `regex_mask` requires at least one entry in `regex_rules`")
        }
        RegexMaskValidationError::TooManyRegexRules { count, max } => {
            format!("{target_desc} `regex_mask` exceeds maximum of {max} regex rules (got {count})")
        }
        RegexMaskValidationError::InvalidPatternLength { index, reason } => {
            format!("{target_desc} regex_rules[{index}] {reason}")
        }
        RegexMaskValidationError::InvalidRegexSyntax { index, reason } => {
            format!("{target_desc} regex_rules[{index}] invalid regular expression: {reason}")
        }
        RegexMaskValidationError::NamedCaptureGroupForbidden { index, name } => {
            format!(
                "{target_desc} regex_rules[{index}] uses named capture group `{name}`, which is not supported; use unnamed `(...)` capture groups"
            )
        }
        RegexMaskValidationError::NoCaptureGroups { index } => {
            format!(
                "{target_desc} regex_rules[{index}] pattern must define at least one top-level unnamed capture group `(...)`"
            )
        }
        RegexMaskValidationError::TooManyCaptureGroups { index, count, max } => {
            format!(
                "{target_desc} regex_rules[{index}] exceeds maximum of {max} capture groups (got {count})"
            )
        }
        RegexMaskValidationError::CaptureGroupCountMismatch {
            index,
            expected,
            actual,
        } => {
            format!(
                "{target_desc} regex_rules[{index}] pattern defines {expected} top-level capture group(s) but `groups` has {actual} sub-rule(s)"
            )
        }
        RegexMaskValidationError::NestedCompositeForbidden {
            rule_index,
            group_index,
            nested_action,
        } => {
            format!(
                "{target_desc} regex_rules[{rule_index}].groups[{group_index}] cannot nest `{nested_action}` inside `regex_mask`"
            )
        }
        RegexMaskValidationError::LowerEnvNoMatchFallbackForbidden { label, fallback } => {
            format!(
                "lower-env policy forbids `on_no_match: {}` for `regex_mask` on {} {target_desc}",
                fallback.as_str(),
                label.as_str()
            )
        }
        RegexMaskValidationError::LowerEnvSubRuleForbidden {
            label,
            rule_index,
            group_index,
            action: leaf_action,
        } => match (label, leaf_action) {
            (
                ClassificationLabel::PhiDirect | ClassificationLabel::FreeTextPossiblePhi,
                SemiStructuredLeafAction::Redact { keep_last },
            ) => {
                format!(
                    "lower-env policy forbids `redact` with keep_last > {MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST} on {} {target_desc} regex_rules[{rule_index}].groups[{group_index}] (got {keep_last})",
                    label.as_str()
                )
            }
            _ => {
                format!(
                    "lower-env policy forbids `{}` sub-rule in `regex_mask` on {} {target_desc} regex_rules[{rule_index}].groups[{group_index}]",
                    leaf_action.as_str(),
                    label.as_str()
                )
            }
        },
    };
    ServerError::Validation(message)
}

/// Validate an ASCII SQL identifier (`^[A-Za-z_][A-Za-z0-9_]*$`, max 128 chars).
///
/// # Errors
/// Returns [`ServerError::Validation`] if `ident` is empty, too long, or contains any character
/// outside `[A-Za-z0-9_]` or starts with a digit.
pub fn validate_sql_ident(kind: &str, ident: &str) -> Result<()> {
    if ident.is_empty() || ident.len() > MAX_SQL_IDENT_LEN {
        return Err(ServerError::Validation(format!(
            "invalid {kind} identifier length (must be 1..={MAX_SQL_IDENT_LEN})"
        )));
    }
    let bytes = ident.as_bytes();
    let first = bytes[0];
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return Err(ServerError::Validation(format!(
            "invalid {kind} identifier: must start with ASCII letter or `_`"
        )));
    }
    if !bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(ServerError::Validation(format!(
            "invalid {kind} identifier: only ASCII alphanumerics and `_` are allowed"
        )));
    }
    Ok(())
}

/// Returns `true` if the URL authority embeds credentials (userinfo before `@`).
///
/// Azure `abfs://container@account.dfs.core.windows.net/path` and
/// `abfss://container@account.dfs.core.windows.net/path` URLs legitimately carry a single
/// container name before `@` without a colon password; for those schemes only empty, nested `@`,
/// or `:`-delimited userinfo is treated as embedded credentials. All other schemes reject any `@`
/// in the authority.
fn authority_has_embedded_credentials(scheme: &str, authority: &str) -> bool {
    if scheme.eq_ignore_ascii_case("abfs") || scheme.eq_ignore_ascii_case("abfss") {
        if let Some((userinfo, _)) = authority.rsplit_once('@') {
            return userinfo.is_empty() || userinfo.contains(':') || userinfo.contains('@');
        }
        return false;
    }
    authority.contains('@')
}

/// Returns `true` if `raw` looks like a URL (`<scheme>://<authority>...`) whose authority
/// contains embedded credentials.
fn url_string_has_embedded_credentials(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return false;
    };
    if scheme.is_empty()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.' | b':'))
    {
        return false;
    }
    let authority = rest.split(['/', '?', '#', '\\']).next().unwrap_or("");
    authority_has_embedded_credentials(scheme, authority)
}

/// Validate an object-store warehouse base URL before embedding it in generated DuckDB SQL.
///
/// # Errors
/// Returns [`ServerError::Validation`] if `base_url` does not start with an allowed scheme,
/// contains ASCII control characters/newlines, contains SQL statement/comment delimiters,
/// contains query parameters (`?`) or fragments (`#`), or embeds URL userinfo credentials.
pub fn validate_object_store_url(base_url: &str) -> Result<()> {
    let trimmed = base_url.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(
            "object_store_url must be non-empty".to_owned(),
        ));
    }
    let Some((scheme_prefix, rest)) = ALLOWED_WAREHOUSE_SCHEMES
        .iter()
        .copied()
        .find_map(|scheme| trimmed.strip_prefix(scheme).map(|rest| (scheme, rest)))
    else {
        return Err(ServerError::Validation(
            "object_store_url must use an allowed scheme (s3/s3a/az/abfs/abfss/gs/gcs/file/http/https)"
                .to_owned(),
        ));
    };
    if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(ServerError::Validation(
            "object_store_url must not contain control characters or newlines".to_owned(),
        ));
    }
    if trimmed.contains(';') || trimmed.contains("--") || trimmed.contains("/*") {
        return Err(ServerError::Validation(
            "object_store_url must not contain SQL delimiters (`;`, `--`, `/*`)".to_owned(),
        ));
    }
    if rest.contains('?') || rest.contains('#') {
        return Err(ServerError::Validation(
            "object_store_url must not contain query parameters or fragments; store credentials in `secrets` and reference via `secret_id` (ADR 0008)"
                .to_owned(),
        ));
    }
    let scheme_name = scheme_prefix.trim_end_matches("://");
    let authority = rest.split(['/', '?', '#', '\\']).next().unwrap_or("");
    if authority_has_embedded_credentials(scheme_name, authority) {
        return Err(ServerError::Validation(
            "object_store_url must not contain embedded URL credentials; store credentials in `secrets` and reference via `secret_id` (ADR 0008)"
                .to_owned(),
        ));
    }
    if is_azure_object_store_scheme(scheme_name) {
        parse_azure_uri(trimmed).map_err(ServerError::Validation)?;
    }
    Ok(())
}

/// Render a safe DuckDB SQL view script for Iceberg tables (`docs/plan/02-architecture.md` §2.7).
///
/// Validates all schema/table identifiers (`^[A-Za-z_][A-Za-z0-9_]*$`), double-quotes generated
/// view identifiers, validates `base_url` against allowed schemes and control/SQL delimiters,
/// and escapes any single quote (`'` -> `''`) inside the SQL string literal.
pub fn render_duckdb_views_sql(
    sink_label: &str,
    base_url: &str,
    tables: &[(String, String)],
) -> Result<String> {
    validate_object_store_url(base_url)?;
    let normalized_base = base_url.trim().trim_end_matches('/');
    let escaped_base = normalized_base.replace('\'', "''");
    let safe_sink_comment: String = sink_label
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .collect();

    let mut validated_views = Vec::with_capacity(tables.len());
    for (schema, table) in tables {
        validate_sql_ident("schema", schema)?;
        validate_sql_ident("table", table)?;
        let view_name = format!("{schema}_{table}");
        validated_views.push(view_name);
    }
    validated_views.sort();
    validated_views.dedup();

    let mut sql = String::new();
    sql.push_str("-- Generated by unbak (DuckDB Iceberg views)\n");
    sql.push_str("INSTALL iceberg;\nLOAD iceberg;\n");
    sql.push_str(
        "-- Configure your storage credentials via DuckDB CREATE SECRET before querying:\n",
    );
    sql.push_str("-- CREATE SECRET unbak_storage (TYPE S3, PROVIDER CREDENTIAL_CHAIN);\n\n");
    if validated_views.is_empty() {
        sql.push_str(&format!(
            "-- No published Iceberg tables registered yet for sink `{safe_sink_comment}`.\n"
        ));
    } else {
        for view_name in validated_views {
            sql.push_str(&format!(
                "CREATE OR REPLACE VIEW \"{view_name}\" AS\nSELECT * FROM iceberg_scan('{escaped_base}/{view_name}/metadata/v1.metadata.json');\n\n"
            ));
        }
    }
    Ok(sql)
}

/// Allowed remote object-store URI schemes for `mssql-bak` connection `uri` fields.
const ALLOWED_MSSQL_BAK_REMOTE_SCHEMES: &[&str] =
    &["s3", "s3a", "az", "abfs", "abfss", "gs", "gcs"];

/// Percent-decode a local backup path string, rejecting malformed `%XX` escapes, invalid UTF-8,
/// NUL bytes, and ASCII control characters.
fn percent_decode_local_path(input: &str) -> Result<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            if i + 2 >= bytes.len() {
                return Err(ServerError::Validation(
                    "mssql-bak path contains a malformed percent-encoding sequence".to_owned(),
                ));
            }
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            let (Some(h), Some(l)) = (hi, lo) else {
                return Err(ServerError::Validation(
                    "mssql-bak path contains an invalid hex escape".to_owned(),
                ));
            };
            let decoded = u8::try_from((h << 4) | l).unwrap_or(0);
            if decoded == 0 || decoded < 0x20 || decoded == 0x7f {
                return Err(ServerError::Validation(
                    "mssql-bak path must not contain NUL bytes or control characters".to_owned(),
                ));
            }
            out.push(decoded);
            i += 3;
        } else {
            if b == 0 || b < 0x20 || b == 0x7f {
                return Err(ServerError::Validation(
                    "mssql-bak path must not contain NUL bytes or control characters".to_owned(),
                ));
            }
            out.push(b);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| {
        ServerError::Validation(
            "mssql-bak path must be valid UTF-8 after percent-decoding".to_owned(),
        )
    })
}

/// Normalize a local path by collapsing redundant slashes and stripping `.` components while
/// rejecting backslashes, `..` parent-directory components, and platform path prefixes.
fn normalize_local_backup_path(raw_path: &str) -> Result<PathBuf> {
    if raw_path.contains('\\') {
        return Err(ServerError::Validation(
            "mssql-bak local path must not contain backslashes".to_owned(),
        ));
    }

    let is_abs = raw_path.starts_with('/');
    let mut normalized = PathBuf::new();
    if is_abs {
        normalized.push("/");
    }

    let mut has_normal = false;
    for comp in Path::new(raw_path).components() {
        match comp {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(seg) => {
                has_normal = true;
                normalized.push(seg);
            }
            Component::ParentDir => {
                return Err(ServerError::Validation(
                    "mssql-bak local path must not contain `..` parent-directory traversal segments"
                        .to_owned(),
                ));
            }
            Component::Prefix(_) => {
                return Err(ServerError::Validation(
                    "mssql-bak local path must not contain platform drive prefixes".to_owned(),
                ));
            }
        }
    }

    if !has_normal {
        return Err(ServerError::Validation(
            "mssql-bak local path must specify a backup file path".to_owned(),
        ));
    }

    Ok(normalized)
}

fn validate_mssql_bak_location(
    field_name: &str,
    raw: &str,
    allowed_backup_prefix: Option<&Path>,
) -> Result<()> {
    if raw.bytes().any(|b| b == 0 || b < 0x20 || b == 0x7f) {
        return Err(ServerError::Validation(format!(
            "mssql-bak config `{field_name}` must not contain NUL bytes or control characters"
        )));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(format!(
            "mssql-bak config `{field_name}` must be non-empty"
        )));
    }

    // Reject `file:` without `://` (e.g., `file:/etc/passwd`).
    if trimmed
        .as_bytes()
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"file:"))
        && !trimmed
            .as_bytes()
            .get(5..)
            .is_some_and(|rest| rest.starts_with(b"//"))
    {
        return Err(ServerError::Validation(format!(
            "mssql-bak config `{field_name}` uses a malformed `file:` URI"
        )));
    }

    let (is_file_uri, local_raw) = if let Some((scheme_raw, rest)) = trimmed.split_once("://") {
        if field_name == "path" {
            return Err(ServerError::Validation(
                "mssql-bak config `path` must be a local filesystem path without a URI scheme"
                    .to_owned(),
            ));
        }
        let scheme = scheme_raw.to_ascii_lowercase();
        if scheme == "file" {
            if rest.contains('?') || rest.contains('#') {
                return Err(ServerError::Validation(
                    "mssql-bak `file://` URI must not contain query parameters or fragments"
                        .to_owned(),
                ));
            }
            let stripped = if rest
                .as_bytes()
                .get(..10)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"localhost/"))
            {
                &rest[9..]
            } else {
                rest
            };
            (true, stripped)
        } else if ALLOWED_MSSQL_BAK_REMOTE_SCHEMES.contains(&scheme.as_str()) {
            if rest.contains('?') || rest.contains('#') {
                return Err(ServerError::Validation(format!(
                    "mssql-bak config `{field_name}` must not contain query parameters or fragments; store credentials in `secrets` and reference via `secret_id` (ADR 0008)"
                )));
            }
            if rest.chars().any(|c| c.is_whitespace() || c.is_control()) {
                return Err(ServerError::Validation(format!(
                    "mssql-bak config `{field_name}` must not contain whitespace or control characters"
                )));
            }
            let (raw_bucket, _) = rest.split_once('/').unwrap_or((rest, ""));
            if authority_has_embedded_credentials(&scheme, raw_bucket) {
                return Err(ServerError::Validation(format!(
                    "mssql-bak config `{field_name}` must not contain embedded URL credentials; store credentials in `secrets` and reference via `secret_id` (ADR 0008)"
                )));
            }
            if is_azure_object_store_scheme(&scheme) {
                parse_azure_uri(trimmed).map_err(ServerError::Validation)?;
            } else if !is_valid_object_store_bucket(raw_bucket) {
                return Err(ServerError::Validation(format!(
                    "mssql-bak config `{field_name}` must specify a valid object-store bucket or container name"
                )));
            }
            let decoded = percent_decode_local_path(rest)?;
            if decoded.contains('\\')
                || Path::new(&decoded)
                    .components()
                    .any(|c| matches!(c, Component::ParentDir))
            {
                return Err(ServerError::Validation(format!(
                    "mssql-bak config `{field_name}` must not contain `..` traversal segments"
                )));
            }
            return Ok(());
        } else {
            return Err(ServerError::Validation(format!(
                "mssql-bak config `{field_name}` uses an unsupported URI scheme"
            )));
        }
    } else {
        (false, trimmed)
    };

    let decoded = if is_file_uri {
        percent_decode_local_path(local_raw)?
    } else {
        // Also reject percent-encoded traversal in plain paths or check raw bytes directly.
        if local_raw.bytes().any(|b| b == 0 || b < 0x20 || b == 0x7f) {
            return Err(ServerError::Validation(format!(
                "mssql-bak config `{field_name}` must not contain NUL bytes or control characters"
            )));
        }
        local_raw.to_owned()
    };

    let normalized = normalize_local_backup_path(&decoded)?;
    if normalized.is_absolute() {
        let Some(prefix) = allowed_backup_prefix else {
            return Err(ServerError::Validation(format!(
                "mssql-bak config `{field_name}` must be a relative path unless the server configures an allowed backup directory"
            )));
        };
        let norm_prefix = normalize_local_backup_path(&prefix.to_string_lossy())?;
        if !normalized.starts_with(&norm_prefix) || normalized == norm_prefix {
            return Err(ServerError::Validation(format!(
                "mssql-bak config `{field_name}` must reside within the configured allowed backup directory"
            )));
        }
    }

    Ok(())
}

/// Maximum accepted byte length for a PEM CA certificate bundle in `config.ca_certificate`
/// (256 KiB).
const MAX_CA_CERTIFICATE_PEM_BYTES: usize = 256 * 1024;

/// Extract the optional `tls_client_secret_id` UUID from a connector config JSON object.
///
/// # Errors
/// Returns [`ServerError::Validation`] if `tls_client_secret_id` is present and not a valid UUID
/// string (or `null` / empty string).
pub fn extract_tls_client_secret_id(config: &serde_json::Value) -> Result<Option<Uuid>> {
    let Some(obj) = config.as_object() else {
        return Ok(None);
    };
    let Some(val) = obj.get("tls_client_secret_id") else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(raw) = val.as_str() else {
        return Err(ServerError::Validation(
            "postgres config `tls_client_secret_id` must be a UUID string".to_owned(),
        ));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    Uuid::parse_str(trimmed).map(Some).map_err(|_| {
        ServerError::Validation(
            "postgres config `tls_client_secret_id` must be a valid UUID".to_owned(),
        )
    })
}

/// Validate a PEM-encoded X.509 CA certificate (or multi-certificate CA bundle) supplied in
/// `config.ca_certificate`.
///
/// Enforces ADR 0008 by rejecting any private key PEM block (`BEGIN ... PRIVATE KEY`) pasted into
/// the public CA certificate field, and ensures at least one valid Base64-encoded ASN.1 SEQUENCE
/// `CERTIFICATE` PEM block is present.
///
/// # Errors
/// Returns [`ServerError::Validation`] if the PEM string is empty, exceeds 256 KiB, contains a
/// private key or non-certificate PEM block, or has malformed PEM/Base64/DER encoding.
pub fn validate_pem_ca_certificate(pem: &str) -> Result<()> {
    use base64::Engine as _;

    if pem.len() > MAX_CA_CERTIFICATE_PEM_BYTES {
        return Err(ServerError::Validation(format!(
            "`ca_certificate` exceeds the maximum allowed size of {MAX_CA_CERTIFICATE_PEM_BYTES} bytes"
        )));
    }
    let trimmed = pem.trim();
    if trimmed.is_empty() {
        return Err(ServerError::Validation(
            "`ca_certificate` must be a non-empty PEM-encoded X.509 certificate".to_owned(),
        ));
    }

    let mut cert_count: usize = 0;
    let mut in_cert = false;
    let mut b64_buf = String::new();

    for raw_line in trimmed.lines() {
        let line = raw_line.trim();
        if line.starts_with("-----BEGIN ") && line.ends_with("-----") {
            if in_cert {
                return Err(ServerError::Validation(
                    "`ca_certificate` contains a nested or unclosed PEM block".to_owned(),
                ));
            }
            let upper = line.to_ascii_uppercase();
            if upper.contains("PRIVATE KEY") {
                return Err(ServerError::Validation(
                    "`ca_certificate` must not contain private key PEM blocks; store client keys in Keys & Secrets with purpose `tls_client_cert` (ADR 0008)"
                        .to_owned(),
                ));
            }
            if line != "-----BEGIN CERTIFICATE-----" {
                return Err(ServerError::Validation(
                    "`ca_certificate` must contain only `-----BEGIN CERTIFICATE-----` PEM blocks"
                        .to_owned(),
                ));
            }
            in_cert = true;
            b64_buf.clear();
        } else if line.starts_with("-----END ") && line.ends_with("-----") {
            if !in_cert || line != "-----END CERTIFICATE-----" {
                return Err(ServerError::Validation(
                    "`ca_certificate` has a mismatched or unexpected PEM footer".to_owned(),
                ));
            }
            if b64_buf.is_empty() {
                return Err(ServerError::Validation(
                    "`ca_certificate` contains an empty PEM certificate block".to_owned(),
                ));
            }
            let der = base64::engine::general_purpose::STANDARD
                .decode(&b64_buf)
                .map_err(|_| {
                    ServerError::Validation(
                        "`ca_certificate` contains invalid Base64 data in a PEM certificate block"
                            .to_owned(),
                    )
                })?;
            // Valid X.509 DER certificates always begin with ASN.1 SEQUENCE tag 0x30.
            if der.len() < 4 || der.first().copied() != Some(0x30) {
                return Err(ServerError::Validation(
                    "`ca_certificate` PEM block does not contain a valid DER X.509 certificate"
                        .to_owned(),
                ));
            }
            cert_count += 1;
            in_cert = false;
            b64_buf.clear();
        } else if in_cert {
            b64_buf.push_str(line);
        }
    }

    if in_cert {
        return Err(ServerError::Validation(
            "`ca_certificate` has an unclosed `-----BEGIN CERTIFICATE-----` PEM block".to_owned(),
        ));
    }
    if cert_count == 0 {
        return Err(ServerError::Validation(
            "`ca_certificate` must contain at least one `-----BEGIN CERTIFICATE-----` PEM block"
                .to_owned(),
        ));
    }
    Ok(())
}

/// Validate connector-specific configuration fields before persisting a source connection.
///
/// For `mssql-bak` connections, validates `config.uri` and `config.path` (when present) by
/// rejecting NUL/control bytes, `..` parent-directory components (including percent-encoded
/// `file://` URIs and redundant slashes), unexpected URI schemes, and arbitrary absolute host
/// paths outside `allowed_backup_prefix`.
///
/// For `postgres` connections, validates optional `config.ca_certificate` (rejecting private key
/// PEM blocks and malformed PEM) and optional `config.tls_client_secret_id` (valid UUID).
///
/// # Errors
/// Returns [`ServerError::Validation`] if any connector field violates confinement, PEM, or syntax
/// rules.
/// Validate optional PostgreSQL logical replication (`pgoutput` WAL CDC) connection fields:
/// `replication_slot`, `publication_name`, and `initial_snapshot_mode`.
///
/// # Errors
/// Returns [`ServerError::Validation`] when any logical replication field has an invalid format
/// or only one of `replication_slot` / `publication_name` is supplied.
pub fn validate_postgres_logical_replication_config(
    obj: &serde_json::Map<String, serde_json::Value>,
) -> Result<()> {
    let parse_opt_str = |key: &str| -> Result<Option<&str>> {
        match obj.get(key) {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(serde_json::Value::String(s)) => {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(trimmed))
                }
            }
            Some(_) => Err(ServerError::Validation(format!(
                "postgres config `{key}` must be a string"
            ))),
        }
    };

    let slot = parse_opt_str("replication_slot")?;
    let publication = parse_opt_str("publication_name")?;
    let snapshot_mode = parse_opt_str("initial_snapshot_mode")?;

    if let Some(s) = slot {
        let valid = !s.is_empty()
            && s.len() <= 63
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
        if !valid {
            return Err(ServerError::Validation(
                "postgres config `replication_slot` must be 1..=63 characters of [a-z0-9_]"
                    .to_owned(),
            ));
        }
    }

    if let Some(p) = publication {
        let mut bytes = p.bytes();
        let first_ok = bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_');
        let rest_ok = bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if p.len() > 63 || !first_ok || !rest_ok {
            return Err(ServerError::Validation(
                "postgres config `publication_name` must be a valid PostgreSQL identifier (1..=63 characters of [A-Za-z0-9_], starting with a letter or `_`)"
                    .to_owned(),
            ));
        }
    }

    if slot.is_some() != publication.is_some() {
        return Err(ServerError::Validation(
            "postgres config `replication_slot` and `publication_name` must both be specified when enabling WAL CDC"
                .to_owned(),
        ));
    }

    if let Some(mode) = snapshot_mode
        && !matches!(mode, "initial" | "never" | "always")
    {
        return Err(ServerError::Validation(format!(
            "postgres config `initial_snapshot_mode` must be one of `initial`, `never`, or `always` (got `{mode}`)"
        )));
    }

    Ok(())
}

/// Validate connector-specific configuration fields for safety and syntax (path confinement,
/// PEM certificates, TLS client secret references, and optional PostgreSQL logical replication
/// settings).
///
/// # Errors
/// Returns [`ServerError::Validation`] if any connector field violates confinement, PEM, or syntax
/// rules.
pub fn validate_connection_config(
    kind: &str,
    config: &serde_json::Value,
    allowed_backup_prefix: Option<&Path>,
) -> Result<()> {
    let trimmed_kind = kind.trim();
    let Some(obj) = config.as_object() else {
        return Ok(());
    };
    if trimmed_kind == "postgres" {
        if let Some(ca_val) = obj.get("ca_certificate")
            && !ca_val.is_null()
        {
            let Some(ca_str) = ca_val.as_str() else {
                return Err(ServerError::Validation(
                    "postgres config `ca_certificate` must be a PEM string".to_owned(),
                ));
            };
            validate_pem_ca_certificate(ca_str)?;
        }
        let _ = extract_tls_client_secret_id(config)?;
        validate_postgres_logical_replication_config(obj)?;
        return Ok(());
    }
    if trimmed_kind != "mssql-bak" {
        return Ok(());
    }
    let has_custom_endpoint = ["endpoint", "endpoint_url"]
        .iter()
        .any(|k| config_trimmed_str(config, k).is_some());
    let config_account = if let Some(val) = obj.get("account_name") {
        if val.is_null() {
            None
        } else {
            let Some(raw) = val.as_str() else {
                return Err(ServerError::Validation(
                    "mssql-bak config `account_name` must be a string".to_owned(),
                ));
            };
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }
    } else {
        None
    };
    for key in ["uri", "backup_uri", "backup_path", "path"] {
        if let Some(val) = obj.get(key) {
            if val.is_null() {
                continue;
            }
            let Some(raw) = val.as_str() else {
                return Err(ServerError::Validation(format!(
                    "mssql-bak config `{key}` must be a string"
                )));
            };
            validate_mssql_bak_location(key, raw, allowed_backup_prefix)?;
            if let Some(parsed) = parse_azure_uri(raw).map_err(ServerError::Validation)? {
                resolve_azure_account_name(
                    parsed.uri_account.as_deref(),
                    config_account,
                    has_custom_endpoint,
                )
                .map_err(ServerError::Validation)?;
            }
        }
    }
    Ok(())
}

/// Recursively reject credential-like field names inside non-secret JSON configuration objects
/// (`Connection.config` and `SinkRecord.config`), enforcing ADR 0008 `secret_id` indirection.
///
/// Permits top-level `tls_client_secret_id` solely when it holds `null` or a UUID secret reference
/// (never raw key material), and rejects private-key PEM blocks pasted into `ca_certificate`.
///
/// # Errors
/// Returns [`ServerError::Validation`] naming only the disallowed key path (never its value).
pub fn reject_credential_keys_in_config(config: &serde_json::Value) -> Result<()> {
    fn walk(val: &serde_json::Value, path: &str) -> Result<()> {
        match val {
            serde_json::Value::Object(map) => {
                for (key, child) in map {
                    let normalized = key.to_ascii_lowercase().replace('-', "_");
                    if path.is_empty() && normalized == "tls_client_secret_id" {
                        let is_valid_ref = match child {
                            serde_json::Value::Null => true,
                            serde_json::Value::String(s) => {
                                let t = s.trim();
                                t.is_empty() || Uuid::parse_str(t).is_ok()
                            }
                            _ => false,
                        };
                        if is_valid_ref {
                            continue;
                        }
                    }
                    if FORBIDDEN_CONFIG_CREDENTIAL_TOKENS
                        .iter()
                        .any(|tok| normalized.contains(tok))
                    {
                        let key_path = if path.is_empty() {
                            key.clone()
                        } else {
                            format!("{path}.{key}")
                        };
                        return Err(ServerError::Validation(format!(
                            "config key `{key_path}` appears to hold credentials; store credentials in `secrets` and reference via `secret_id` (ADR 0008)"
                        )));
                    }
                    if path.is_empty()
                        && normalized == "ca_certificate"
                        && let serde_json::Value::String(s) = child
                    {
                        let upper = s.to_ascii_uppercase();
                        if upper.contains("-----BEGIN") && upper.contains("PRIVATE KEY") {
                            return Err(ServerError::Validation(
                                "config key `ca_certificate` must not contain private key PEM blocks; store client keys in `secrets` with purpose `tls_client_cert` (ADR 0008)"
                                    .to_owned(),
                            ));
                        }
                    }
                    let next_path = if path.is_empty() {
                        key.clone()
                    } else {
                        format!("{path}.{key}")
                    };
                    walk(child, &next_path)?;
                }
            }
            serde_json::Value::Array(items) => {
                for (idx, item) in items.iter().enumerate() {
                    let next_path = format!("{path}[{idx}]");
                    walk(item, &next_path)?;
                }
            }
            serde_json::Value::String(s) if url_string_has_embedded_credentials(s) => {
                let key_path = if path.is_empty() { "config" } else { path };
                return Err(ServerError::Validation(format!(
                    "config key `{key_path}` contains a URL with embedded credentials; store credentials in `secrets` and reference via `secret_id` (ADR 0008)"
                )));
            }
            _ => {}
        }
        Ok(())
    }
    walk(config, "")
}

/// Maximum character length persisted for operator-visible error detail strings (such as
/// `DiscoveryJob.error_detail` and `RunPartition.error_detail`).
pub const MAX_ERROR_DETAIL_CHARS: usize = 512;

/// Placeholder substituted for scrubbed secrets, credentials, and tokens in error details.
const REDACTED_ERROR_PLACEHOLDER: &str = "<redacted>";

/// Legacy opaque bearer token prefix scrubbed from error details even after `#118` removed
/// legacy opaque bearer issuance.
const LEGACY_TOKEN_PREFIX: &str = "unbak_tok_";

fn chain_cow<'a, F>(input: Cow<'a, str>, f: F) -> Cow<'a, str>
where
    F: for<'b> FnOnce(&'b str) -> Cow<'b, str>,
{
    match input {
        Cow::Borrowed(s) => f(s),
        Cow::Owned(s) => match f(&s) {
            Cow::Borrowed(out) => {
                if out.len() == s.len() && out.as_ptr() == s.as_ptr() {
                    Cow::Owned(s)
                } else {
                    Cow::Owned(out.to_owned())
                }
            }
            Cow::Owned(out) => Cow::Owned(out),
        },
    }
}

/// Core credential-scrubbing pipeline (passes 1–5): strips control characters, scrubs URI
/// credentials/queries, unbak tokens, HTTP auth schemes, and credential key-value pairs.
/// Returns `Cow::Borrowed` when no normalization or redaction occurs.
fn scrub_credentials(raw: &str) -> Cow<'_, str> {
    let normalized = strip_control_chars(raw);
    if normalized.is_empty() {
        return normalized;
    }
    let scrubbed_uris = chain_cow(normalized, scrub_uri_credentials);
    let scrubbed_unbak = chain_cow(scrubbed_uris, scrub_unbak_tokens);
    let scrubbed_auth = chain_cow(scrubbed_unbak, scrub_auth_schemes);
    chain_cow(scrubbed_auth, scrub_credential_kv_pairs)
}

/// Sensitive data value redaction pipeline (passes 6–10): scrubs quoted SQL literals, emails,
/// SSNs, card numbers, and phone numbers.
fn scrub_pii_and_sql<'a>(input: Cow<'a, str>) -> Cow<'a, str> {
    let scrubbed_sql = chain_cow(input, scrub_quoted_sql_literals);
    let scrubbed_emails = chain_cow(scrubbed_sql, scrub_emails);
    let scrubbed_ssns = chain_cow(scrubbed_emails, scrub_ssns);
    let scrubbed_cards = chain_cow(scrubbed_ssns, scrub_card_numbers);
    chain_cow(scrubbed_cards, scrub_phone_numbers)
}

/// Sanitize and length-bound an operator-visible error detail string before persistence
/// (`docs/CODING_GUIDELINES.md` §1).
///
/// The sanitizer:
/// - normalizes `\r`, `\n`, and `\t` to single spaces and strips all other control characters;
/// - redacts URI userinfo (`scheme://user:pass@host` → `scheme://<redacted>@host`) and URI query
///   strings (`scheme://host/path?sig=...` → `scheme://host/path?<redacted>`);
/// - redacts `unbak_tok_...` and `unbak_pqt_...` bearer tokens;
/// - redacts `Bearer <token>` and `Basic <token>` authorization values;
/// - redacts values of key-value pairs whose normalized key matches
///   `FORBIDDEN_CONFIG_CREDENTIAL_TOKENS` or signature query/header keys (`sig`, `signature`,
///   `x_amz_signature`, `x_amz_credential`), supporting `=` and `:` delimiters and quoted values;
/// - caps the output at [`MAX_ERROR_DETAIL_CHARS`] Unicode scalar values.
#[must_use]
pub fn sanitize_error_detail(raw: &str) -> String {
    let scrubbed = scrub_credentials(raw);
    chain_cow(scrubbed, |s| {
        truncate_error_detail(s, MAX_ERROR_DETAIL_CHARS)
    })
    .into_owned()
}

/// Sanitize a structured run log message for the default redacted stream by running the full
/// credential/token/control-character redaction pipeline PLUS sensitive data value redaction
/// (quoted SQL literals, emails, SSNs, card numbers, and phone numbers → `<redacted>`), capped
/// at [`MAX_RUN_LOG_MESSAGE_CHARS`] Unicode scalar values.
#[must_use]
pub fn sanitize_run_log_message(raw: &str) -> String {
    let scrubbed = scrub_credentials(raw);
    let redacted = scrub_pii_and_sql(scrubbed);
    chain_cow(redacted, |s| {
        truncate_error_detail(s, MAX_RUN_LOG_MESSAGE_CHARS)
    })
    .into_owned()
}

/// Sanitize a structured run log message into the default redacted message and, when
/// `capture_diagnostic` is `true`, an opt-in diagnostic message that shares the first 5
/// credential-scrubbing passes instead of running them twice.
///
/// The diagnostic message is truncated at [`MAX_RUN_LOG_MESSAGE_CHARS`] from the
/// credential-scrubbed intermediate string before PII and SQL literal redaction runs.
#[must_use]
pub fn sanitize_run_log_message_pair(
    raw: &str,
    capture_diagnostic: bool,
) -> (String, Option<String>) {
    let scrubbed = scrub_credentials(raw);
    let diagnostic = capture_diagnostic
        .then(|| truncate_error_detail(&scrubbed, MAX_RUN_LOG_MESSAGE_CHARS).into_owned());
    let redacted = scrub_pii_and_sql(scrubbed);
    let redacted = chain_cow(redacted, |s| {
        truncate_error_detail(s, MAX_RUN_LOG_MESSAGE_CHARS)
    })
    .into_owned();
    (redacted, diagnostic)
}

/// Sanitize an optional operator-supplied diagnostic reason by stripping control characters,
/// scrubbing credentials/tokens, and capping length at [`MAX_DIAGNOSTIC_REASON_CHARS`].
/// Returns `None` if empty after trimming.
#[must_use]
pub fn sanitize_diagnostic_reason(raw: Option<&str>) -> Option<String> {
    let scrubbed = scrub_credentials(raw?);
    if scrubbed.is_empty() {
        return None;
    }
    Some(
        chain_cow(scrubbed, |s| {
            truncate_error_detail(s, MAX_DIAGNOSTIC_REASON_CHARS)
        })
        .into_owned(),
    )
}

fn is_value_boundary_char(ch: Option<char>) -> bool {
    ch.is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
}

fn scrub_quoted_sql_literals(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    if !bytes.contains(&b'\'') {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let is_unicode_prefix = (bytes[i] == b'N' || bytes[i] == b'n')
            && i + 1 < bytes.len()
            && bytes[i + 1] == b'\''
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric());

        let quote_pos = if is_unicode_prefix {
            Some(i + 1)
        } else if bytes[i] == b'\'' {
            let prev_alnum = i > 0 && bytes[i - 1].is_ascii_alphanumeric();
            let next_alnum = i + 1 < bytes.len() && bytes[i + 1].is_ascii_alphanumeric();
            if prev_alnum && next_alnum {
                None
            } else {
                Some(i)
            }
        } else {
            None
        };

        if let Some(q) = quote_pos {
            let mut j = q + 1;
            let mut closed_end = None;
            while j < bytes.len() {
                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                    j += 2;
                    continue;
                }
                if bytes[j] == b'\'' {
                    if j + 1 < bytes.len() && bytes[j + 1] == b'\'' {
                        j += 2;
                        continue;
                    }
                    closed_end = Some(j + 1);
                    break;
                }
                j += 1;
            }
            if let Some(end) = closed_end {
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[flushed..i]);
                buf.push_str(REDACTED_ERROR_PLACEHOLDER);
                i = end;
                flushed = end;
                continue;
            }
        }

        i += 1;
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

fn is_email_local_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn is_email_domain_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')
}

fn scrub_emails(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    if !bytes.contains(&b'@') {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut cursor = 0usize;

    while let Some(rel_at) = input[cursor..].find('@') {
        let at_pos = cursor + rel_at;
        let mut local_start = at_pos;
        while local_start > cursor && is_email_local_byte(bytes[local_start - 1]) {
            local_start -= 1;
        }
        let local = &input[local_start..at_pos];
        let preceded_by_redacted_tag = local_start > 0 && bytes[local_start - 1] == b'>';
        let valid_local = !local.is_empty()
            && !preceded_by_redacted_tag
            && local
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && local
                .as_bytes()
                .last()
                .is_some_and(u8::is_ascii_alphanumeric);

        let mut domain_end = at_pos + 1;
        while domain_end < bytes.len() && is_email_domain_byte(bytes[domain_end]) {
            domain_end += 1;
        }
        while domain_end > at_pos + 1 && bytes[domain_end - 1] == b'.' {
            domain_end -= 1;
        }
        let domain = &input[at_pos + 1..domain_end];
        let valid_domain = !domain.is_empty()
            && domain.contains('.')
            && domain
                .rsplit('.')
                .next()
                .is_some_and(|tld| tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphabetic()));

        if valid_local && valid_domain {
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
            buf.push_str(&input[flushed..local_start]);
            buf.push_str(REDACTED_ERROR_PLACEHOLDER);
            cursor = domain_end;
            flushed = domain_end;
        } else {
            cursor = at_pos + 1;
        }
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

fn scrub_ssns(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    if bytes.len() < 11 || !bytes.contains(&b'-') {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut i = 0usize;

    while i + 11 <= bytes.len() {
        if bytes[i + 3] == b'-'
            && bytes[i + 6] == b'-'
            && bytes[i].is_ascii_digit()
            && bytes[i + 1].is_ascii_digit()
            && bytes[i + 2].is_ascii_digit()
            && bytes[i + 4].is_ascii_digit()
            && bytes[i + 5].is_ascii_digit()
            && bytes[i + 7].is_ascii_digit()
            && bytes[i + 8].is_ascii_digit()
            && bytes[i + 9].is_ascii_digit()
            && bytes[i + 10].is_ascii_digit()
        {
            let prev = input[..i].chars().next_back();
            let next = input[i + 11..].chars().next();
            if is_value_boundary_char(prev)
                && prev != Some('.')
                && is_value_boundary_char(next)
                && next != Some('.')
            {
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[flushed..i]);
                buf.push_str(REDACTED_ERROR_PLACEHOLDER);
                i += 11;
                flushed = i;
                continue;
            }
        }
        i += 1;
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

fn passes_luhn(digits: &[u8]) -> bool {
    let mut sum = 0u32;
    let mut double = false;
    for &d in digits.iter().rev() {
        let mut val = u32::from(d);
        if double {
            val *= 2;
            if val > 9 {
                val -= 9;
            }
        }
        sum += val;
        double = !double;
    }
    sum.is_multiple_of(10)
}

fn scrub_card_numbers(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    if bytes.len() < 13 || !bytes.iter().any(u8::is_ascii_digit) {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let prev = input[..i].chars().next_back();
            if is_value_boundary_char(prev) && prev != Some('.') {
                let mut j = i;
                let mut digits = [0u8; 21];
                let mut digit_len = 0usize;
                let mut groups = [0usize; 5];
                let mut group_len = 0usize;
                let mut current_group = 0usize;
                let mut last_was_sep = false;

                while j < bytes.len() && digit_len <= 20 {
                    if bytes[j].is_ascii_digit() {
                        digits[digit_len] = bytes[j] - b'0';
                        digit_len += 1;
                        current_group += 1;
                        last_was_sep = false;
                        j += 1;
                    } else if (bytes[j] == b'-' || bytes[j] == b' ')
                        && !last_was_sep
                        && j + 1 < bytes.len()
                        && bytes[j + 1].is_ascii_digit()
                    {
                        if group_len < groups.len() {
                            groups[group_len] = current_group;
                        }
                        group_len += 1;
                        current_group = 0;
                        last_was_sep = true;
                        j += 1;
                    } else {
                        break;
                    }
                }
                if current_group > 0 {
                    if group_len < groups.len() {
                        groups[group_len] = current_group;
                    }
                    group_len += 1;
                }

                let next = input[j..].chars().next();
                let valid_end = is_value_boundary_char(next) && next != Some('.');
                let is_card_len = (13..=19).contains(&digit_len);
                let is_four_by_four = group_len == 4 && groups[..4] == [4, 4, 4, 4];

                if valid_end
                    && is_card_len
                    && (passes_luhn(&digits[..digit_len]) || is_four_by_four)
                {
                    let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                    buf.push_str(&input[flushed..i]);
                    buf.push_str(REDACTED_ERROR_PLACEHOLDER);
                    i = j;
                    flushed = j;
                    continue;
                }
            }
        }

        i += 1;
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

fn match_phone_at(input: &str, start: usize) -> Option<usize> {
    let bytes = input.as_bytes();
    let prev = input[..start].chars().next_back();
    if !is_value_boundary_char(prev) || prev == Some('.') {
        return None;
    }

    let mut pos = start;
    let mut has_country_code = false;
    if bytes.get(pos) == Some(&b'+') {
        pos += 1;
        let cc_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() && pos - cc_start < 3 {
            pos += 1;
        }
        if pos == cc_start || pos >= bytes.len() || !matches!(bytes[pos], b'-' | b' ' | b'.') {
            return None;
        }
        pos += 1;
        has_country_code = true;
    }

    // Pattern A: (DDD)[ -.]?DDD[- .]DDDD
    if bytes.get(pos) == Some(&b'(')
        && pos + 5 <= bytes.len()
        && bytes[pos + 1].is_ascii_digit()
        && bytes[pos + 2].is_ascii_digit()
        && bytes[pos + 3].is_ascii_digit()
        && bytes[pos + 4] == b')'
    {
        let mut p = pos + 5;
        if p < bytes.len() && matches!(bytes[p], b' ' | b'-' | b'.') {
            p += 1;
        }
        if p + 8 <= bytes.len()
            && bytes[p].is_ascii_digit()
            && bytes[p + 1].is_ascii_digit()
            && bytes[p + 2].is_ascii_digit()
            && matches!(bytes[p + 3], b'-' | b'.' | b' ')
            && bytes[p + 4].is_ascii_digit()
            && bytes[p + 5].is_ascii_digit()
            && bytes[p + 6].is_ascii_digit()
            && bytes[p + 7].is_ascii_digit()
        {
            let end = p + 8;
            let next = input[end..].chars().next();
            if is_value_boundary_char(next) && next != Some('.') {
                return Some(end);
            }
        }
        return None;
    }

    // Pattern B: DDD[-.]DDD[-.]DDDD (or with leading +country code)
    if pos + 12 <= bytes.len()
        && bytes[pos].is_ascii_digit()
        && bytes[pos + 1].is_ascii_digit()
        && bytes[pos + 2].is_ascii_digit()
        && matches!(bytes[pos + 3], b'-' | b'.' | b' ')
        && bytes[pos + 4].is_ascii_digit()
        && bytes[pos + 5].is_ascii_digit()
        && bytes[pos + 6].is_ascii_digit()
        && matches!(bytes[pos + 7], b'-' | b'.' | b' ')
        && bytes[pos + 8].is_ascii_digit()
        && bytes[pos + 9].is_ascii_digit()
        && bytes[pos + 10].is_ascii_digit()
        && bytes[pos + 11].is_ascii_digit()
    {
        let sep1 = bytes[pos + 3];
        let sep2 = bytes[pos + 7];
        // Require matching separators (and disallow bare spaces unless a country code was present)
        if sep1 == sep2 && (sep1 != b' ' || has_country_code) {
            let end = pos + 12;
            let next = input[end..].chars().next();
            if is_value_boundary_char(next) && next != Some('.') {
                return Some(end);
            }
        }
    }

    None
}

fn scrub_phone_numbers(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    if bytes.len() < 12 {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if (b.is_ascii_digit() || b == b'(' || b == b'+')
            && let Some(end) = match_phone_at(input, i)
        {
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
            buf.push_str(&input[flushed..i]);
            buf.push_str(REDACTED_ERROR_PLACEHOLDER);
            i = end;
            flushed = end;
            continue;
        }
        i += 1;
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

/// Sanitize a structured run log stage label by stripping control characters, defaulting empty
/// values to `"execute"`, and capping at [`MAX_RUN_LOG_STAGE_CHARS`] Unicode scalar values.
#[must_use]
pub fn sanitize_run_log_stage(raw: &str) -> String {
    let normalized = strip_control_chars(raw);
    if normalized.is_empty() {
        return "execute".to_owned();
    }
    chain_cow(normalized, |s| {
        truncate_error_detail(s, MAX_RUN_LOG_STAGE_CHARS)
    })
    .into_owned()
}

/// Sanitize arbitrary diagnostic text (such as a webhook response body snippet or redacted
/// payload preview) by stripping control characters, scrubbing credentials/tokens/signatures,
/// and truncating safely at a UTF-8 character boundary to at most `max_bytes` bytes.
#[must_use]
pub fn sanitize_text_bounded_bytes(raw: &str, max_bytes: usize) -> String {
    let scrubbed = scrub_credentials(raw);
    chain_cow(scrubbed, |s| truncate_utf8_bytes_cow(s, max_bytes)).into_owned()
}

fn truncate_utf8_bytes_cow(s: &str, max_bytes: usize) -> Cow<'_, str> {
    if s.len() <= max_bytes {
        return Cow::Borrowed(s);
    }
    if max_bytes < 3 {
        let end = s.floor_char_boundary(max_bytes);
        return Cow::Borrowed(s.get(..end).unwrap_or(""));
    }
    let end = s.floor_char_boundary(max_bytes - 3);
    let mut out = String::with_capacity(end + 3);
    out.push_str(s.get(..end).unwrap_or(""));
    out.push_str("...");
    Cow::Owned(out)
}

/// Truncate `s` to at most `max_bytes` UTF-8 bytes without splitting a multi-byte character.
///
/// When truncation occurs and `max_bytes >= 3`, appends `"..."` within the `max_bytes` budget.
#[must_use]
pub fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    truncate_utf8_bytes_cow(s, max_bytes).into_owned()
}

fn strip_control_chars(raw: &str) -> Cow<'_, str> {
    let trimmed = raw.trim();
    let is_clean = if trimmed.is_ascii() {
        let mut prev_space = false;
        let mut clean = true;
        for &b in trimmed.as_bytes() {
            if b == b' ' {
                if prev_space {
                    clean = false;
                    break;
                }
                prev_space = true;
            } else if b < 0x20 || b == 0x7F {
                clean = false;
                break;
            } else {
                prev_space = false;
            }
        }
        clean
    } else {
        let mut prev_space = false;
        let mut clean = true;
        for ch in trimmed.chars() {
            if ch == ' ' {
                if prev_space {
                    clean = false;
                    break;
                }
                prev_space = true;
            } else if matches!(ch, '\r' | '\n' | '\t') || ch.is_control() {
                clean = false;
                break;
            } else {
                prev_space = false;
            }
        }
        clean
    };

    if is_clean {
        return Cow::Borrowed(trimmed);
    }

    let mut out = String::with_capacity(trimmed.len());
    let mut prev_space = false;
    for ch in trimmed.chars() {
        if matches!(ch, '\r' | '\n' | '\t' | ' ') {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else if ch.is_control() {
            // Drop all other control characters (NUL, ESC, C0/C1 controls, DEL).
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    let trimmed_end = out.trim_end().len();
    out.truncate(trimmed_end);
    let leading_ws = out.len() - out.trim_start().len();
    if leading_ws > 0 {
        out.drain(..leading_ws);
    }
    Cow::Owned(out)
}

fn is_uri_scheme_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')
}

fn is_authority_delimiter(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '/' | '?' | '#' | '\\' | '"' | '\'' | ')' | ']' | '}' | '>' | ',' | ';'
        )
}

fn is_uri_tail_delimiter(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '"' | '\'' | ')' | ']' | '}' | '>' | ',' | ';' | '`')
}

fn scrub_uri_credentials(input: &str) -> Cow<'_, str> {
    if !input.contains("://") {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut cursor = 0usize;

    while let Some(rel) = input[cursor..].find("://") {
        let sep_idx = cursor + rel;
        let prefix = &input[cursor..sep_idx];
        let scheme_start_rel = prefix
            .char_indices()
            .rev()
            .find(|&(_, c)| !c.is_ascii() || !is_uri_scheme_char(c as u8))
            .map_or(0, |(idx, c)| idx + c.len_utf8());
        let scheme = &prefix[scheme_start_rel..];
        let valid_scheme = !scheme.is_empty()
            && scheme
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphabetic);

        let after_sep = sep_idx + 3;
        if !valid_scheme {
            cursor = after_sep;
            continue;
        }

        let rest = &input[after_sep..];
        let auth_len = rest.find(is_authority_delimiter).unwrap_or(rest.len());
        let authority = &rest[..auth_len];

        if let Some(at_rel) = authority.rfind('@') {
            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
            buf.push_str(&input[flushed..after_sep]);
            buf.push_str(REDACTED_ERROR_PLACEHOLDER);
            flushed = after_sep + at_rel;
        }
        cursor = after_sep + auth_len;

        let tail = &input[cursor..];
        let tail_end = tail.find(is_uri_tail_delimiter).unwrap_or(tail.len());
        let uri_tail = &tail[..tail_end];
        if uri_tail.starts_with('/') || uri_tail.starts_with('?') {
            let frag_start = uri_tail.find('#').unwrap_or(uri_tail.len());
            let before_frag = &uri_tail[..frag_start];
            if let Some((prefix, query_val)) = before_frag.split_once('?') {
                if !query_val.is_empty() {
                    let query_start = cursor + prefix.len() + 1;
                    let query_end = cursor + frag_start;
                    let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                    buf.push_str(&input[flushed..query_start]);
                    buf.push_str(REDACTED_ERROR_PLACEHOLDER);
                    flushed = query_end;
                }
                cursor += tail_end;
            }
        }
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

fn is_token_delimiter(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '"' | '\'' | ',' | ';' | ')' | ']' | '}' | '>' | '&')
}

fn starts_with_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack
        .as_bytes()
        .get(..needle.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(needle.as_bytes()))
}

fn scrub_unbak_tokens(input: &str) -> Cow<'_, str> {
    const MIN_PREFIX_LEN: usize = 10;
    let bytes = input.as_bytes();
    if bytes.len() < MIN_PREFIX_LEN {
        return Cow::Borrowed(input);
    }

    let prefixes = [LEGACY_TOKEN_PREFIX, crate::auth::PQC_TOKEN_PREFIX];
    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut i = 0usize;

    while i + MIN_PREFIX_LEN <= bytes.len() {
        if matches!(bytes[i], b'u' | b'U') {
            let rest = &input[i..];
            if prefixes
                .iter()
                .any(|p| starts_with_ignore_ascii_case(rest, p))
            {
                let end = i + rest.find(is_token_delimiter).unwrap_or(rest.len());
                let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                buf.push_str(&input[flushed..i]);
                buf.push_str(REDACTED_ERROR_PLACEHOLDER);
                i = end;
                flushed = end;
                continue;
            }
        }
        i += 1;
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

fn scrub_auth_schemes(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    if bytes.len() < 7 {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        if matches!(bytes[cursor], b'b' | b'B') {
            let at_boundary = cursor == 0
                || !(bytes[cursor - 1].is_ascii_alphanumeric() || bytes[cursor - 1] == b'_');
            if at_boundary {
                let rest = &input[cursor..];
                let matched_scheme = ["bearer", "basic"]
                    .into_iter()
                    .find(|scheme| starts_with_ignore_ascii_case(rest, scheme));

                if let Some(scheme) = matched_scheme {
                    let after_scheme = &rest[scheme.len()..];
                    let mut sep_len = 0;
                    let mut saw_sep = false;
                    for &b in after_scheme.as_bytes() {
                        if b == b' ' || (!saw_sep && matches!(b, b':' | b'=')) {
                            sep_len += 1;
                            saw_sep = true;
                        } else {
                            break;
                        }
                    }
                    if saw_sep {
                        let value_rest = &after_scheme[sep_len..];
                        let val_len = value_rest
                            .find(is_token_delimiter)
                            .unwrap_or(value_rest.len());
                        if val_len > 0 {
                            let buf = out.get_or_insert_with(|| String::with_capacity(input.len()));
                            buf.push_str(&input[flushed..cursor + scheme.len() + sep_len]);
                            buf.push_str(REDACTED_ERROR_PLACEHOLDER);
                            cursor += scheme.len() + sep_len + val_len;
                            flushed = cursor;
                            continue;
                        }
                    }
                }
            }
        }
        cursor += 1;
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

fn is_ident_key_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

#[inline]
fn normalize_key_byte(b: u8) -> u8 {
    if b == b'-' {
        b'_'
    } else {
        b.to_ascii_lowercase()
    }
}

fn normalized_key_eq(key: &[u8], target: &[u8]) -> bool {
    key.len() == target.len()
        && key
            .iter()
            .zip(target.iter())
            .all(|(&k, &t)| normalize_key_byte(k) == t)
}

fn normalized_key_contains(key: &[u8], needle: &[u8]) -> bool {
    if needle.len() > key.len() {
        return false;
    }
    key.windows(needle.len()).any(|win| {
        win.iter()
            .zip(needle.iter())
            .all(|(&k, &n)| normalize_key_byte(k) == n)
    })
}

fn is_forbidden_credential_key(key: &str) -> bool {
    let kb = key.as_bytes();
    FORBIDDEN_CONFIG_CREDENTIAL_TOKENS
        .iter()
        .any(|tok| normalized_key_contains(kb, tok.as_bytes()))
        || normalized_key_eq(kb, b"sig")
        || normalized_key_eq(kb, b"signature")
        || normalized_key_eq(kb, b"x_amz_signature")
        || normalized_key_eq(kb, b"x_amz_credential")
}

fn consume_quoted_value(s: &str, quote: char) -> usize {
    let mut escaped = false;
    let mut iter = s.char_indices();
    let _ = iter.next();
    for (idx, ch) in iter {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == quote {
            return idx + ch.len_utf8();
        }
    }
    s.len()
}

fn scrub_credential_kv_pairs(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    if !bytes.contains(&b'=') && !bytes.contains(&b':') {
        return Cow::Borrowed(input);
    }

    let mut out: Option<String> = None;
    let mut flushed = 0usize;
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        let cur = bytes[cursor];
        let is_quote = matches!(cur, b'"' | b'\'');
        if is_quote || is_ident_key_byte(cur) {
            let at_boundary = cursor == 0 || !is_ident_key_byte(bytes[cursor - 1]);
            if at_boundary {
                let opening_quote = if is_quote { Some(cur) } else { None };
                let key_offset = usize::from(is_quote);
                let key_start = cursor + key_offset;
                let mut key_end = key_start;
                while key_end < bytes.len() && is_ident_key_byte(bytes[key_end]) {
                    key_end += 1;
                }
                let key_len = key_end - key_start;

                if key_len > 0 {
                    let closing_quote_len = match opening_quote {
                        Some(q) if bytes.get(key_end) == Some(&q) => 1,
                        Some(_) | None => 0,
                    };
                    let quote_matched = opening_quote.is_none() || closing_quote_len > 0;

                    if quote_matched {
                        let mut pos = key_end + closing_quote_len;
                        while pos < bytes.len() && bytes[pos] == b' ' {
                            pos += 1;
                        }
                        if matches!(bytes.get(pos), Some(b'=' | b':')) {
                            let key = &input[key_start..key_end];
                            if is_forbidden_credential_key(key) {
                                pos += 1; // skip delimiter
                                while pos < bytes.len() && bytes[pos] == b' ' {
                                    pos += 1;
                                }
                                let header_end = pos;
                                let val_rest = &input[header_end..];

                                if let Some(val_quote) =
                                    val_rest.chars().next().filter(|&c| c == '"' || c == '\'')
                                {
                                    let val_len = consume_quoted_value(val_rest, val_quote);
                                    let buf = out
                                        .get_or_insert_with(|| String::with_capacity(input.len()));
                                    buf.push_str(&input[flushed..header_end]);
                                    buf.push(val_quote);
                                    buf.push_str(REDACTED_ERROR_PLACEHOLDER);
                                    buf.push(val_quote);
                                    cursor = header_end + val_len;
                                    flushed = cursor;
                                    continue;
                                }

                                let val_len =
                                    val_rest.find(is_token_delimiter).unwrap_or(val_rest.len());
                                if val_len > 0 {
                                    let buf = out
                                        .get_or_insert_with(|| String::with_capacity(input.len()));
                                    buf.push_str(&input[flushed..header_end]);
                                    buf.push_str(REDACTED_ERROR_PLACEHOLDER);
                                    cursor = header_end + val_len;
                                    flushed = cursor;
                                    continue;
                                }
                            }
                        }
                    }
                }
            }
        }
        cursor += 1;
    }

    match out {
        None => Cow::Borrowed(input),
        Some(mut buf) => {
            buf.push_str(&input[flushed..]);
            Cow::Owned(buf)
        }
    }
}

fn truncate_error_detail(s: &str, max_chars: usize) -> Cow<'_, str> {
    if max_chars == 0 {
        return Cow::Borrowed("");
    }
    if s.len() <= max_chars {
        return Cow::Borrowed(s);
    }
    let mut chars = s.char_indices();
    let Some((cut_byte, _)) = chars.nth(max_chars - 1) else {
        return Cow::Borrowed(s);
    };
    if chars.next().is_none() {
        return Cow::Borrowed(s);
    }
    if max_chars == 1 {
        return Cow::Borrowed("…");
    }
    let mut out = String::with_capacity(cut_byte + '…'.len_utf8());
    out.push_str(&s[..cut_byte]);
    out.push('…');
    Cow::Owned(out)
}

/// Compute a deterministic SHA-256 hex digest of a [`PolicyDefinition`].
pub fn hash_policy_definition(definition: &PolicyDefinition) -> Result<String> {
    let bytes = serde_json::to_vec(definition).map_err(|e| {
        ServerError::Internal(format!("failed to serialize policy definition: {e}"))
    })?;
    let mut hasher = Sha256::new();
    hasher.update(b"unbak:policy:v1\0");
    hasher.update(&bytes);
    Ok(hex::encode(hasher.finalize()))
}

/// Active policy reference passed into [`compute_schema_drift`] to link impacted policies.
#[derive(Debug, Clone)]
pub struct ActivePolicyContext<'a> {
    /// Policy metadata.
    pub policy: &'a Policy,
    /// Currently approved policy version.
    pub version: &'a PolicyVersion,
}

struct PolicyLookupIndex<'a> {
    active_policies: &'a [ActivePolicyContext<'a>],
    by_table: HashMap<(&'a str, &'a str), Vec<usize>>,
    by_column: HashMap<(&'a str, &'a str, &'a str), Vec<usize>>,
}

impl<'a> PolicyLookupIndex<'a> {
    fn new(active_policies: &'a [ActivePolicyContext<'a>]) -> Self {
        let mut by_table: HashMap<(&'a str, &'a str), Vec<usize>> = HashMap::new();
        let mut by_column: HashMap<(&'a str, &'a str, &'a str), Vec<usize>> = HashMap::new();
        for (idx, ctx) in active_policies.iter().enumerate() {
            for table in &ctx.version.definition.tables {
                let table_key = (table.schema_name.as_str(), table.table_name.as_str());
                let table_entry = by_table.entry(table_key).or_default();
                if table_entry.last() != Some(&idx) {
                    table_entry.push(idx);
                }
                for col in &table.columns {
                    let col_key = (
                        table.schema_name.as_str(),
                        table.table_name.as_str(),
                        col.column.as_str(),
                    );
                    let col_entry = by_column.entry(col_key).or_default();
                    if col_entry.last() != Some(&idx) {
                        col_entry.push(idx);
                    }
                }
            }
        }
        Self {
            active_policies,
            by_table,
            by_column,
        }
    }

    fn materialize(&self, indices: Option<&Vec<usize>>) -> (Vec<Uuid>, Vec<AffectedPolicyRef>) {
        let Some(indices) = indices else {
            return (Vec::new(), Vec::new());
        };
        let mut ids = Vec::with_capacity(indices.len());
        let mut refs = Vec::with_capacity(indices.len());
        for &idx in indices {
            let ctx = &self.active_policies[idx];
            ids.push(ctx.policy.id);
            refs.push(AffectedPolicyRef {
                policy_id: ctx.policy.id,
                policy_name: ctx.policy.name.clone(),
                policy_version: ctx.version.version,
            });
        }
        (ids, refs)
    }

    fn affected_for_table(
        &self,
        schema_name: &str,
        table_name: &str,
    ) -> (Vec<Uuid>, Vec<AffectedPolicyRef>) {
        self.materialize(self.by_table.get(&(schema_name, table_name)))
    }

    fn affected_for_column(
        &self,
        schema_name: &str,
        table_name: &str,
        column_name: &str,
    ) -> (Vec<Uuid>, Vec<AffectedPolicyRef>) {
        self.materialize(self.by_column.get(&(schema_name, table_name, column_name)))
    }
}

fn nullable_label(nullable: bool) -> &'static str {
    if nullable { "NULL" } else { "NOT NULL" }
}

/// Returns `true` when `definition` allow-lists the table or `(table, column)` targeted by `change`.
pub fn policy_definition_references_change(
    definition: &PolicyDefinition,
    change: &SchemaChange,
) -> bool {
    definition.tables.iter().any(|t| {
        t.schema_name == change.schema_name
            && t.table_name == change.table_name
            && change
                .column_name
                .as_deref()
                .is_none_or(|col| t.columns.iter().any(|c| c.column == col))
    })
}

/// Format a human-readable, zero-PHI dry-run warning string for an unresolved [`SchemaChange`].
pub fn format_schema_drift_warning(change: &SchemaChange) -> String {
    let target = match change.column_name.as_deref() {
        Some(col) => format!("{}.{}.{}", change.schema_name, change.table_name, col),
        None => format!("{}.{}", change.schema_name, change.table_name),
    };
    let severity_label = match change.severity {
        SchemaChangeSeverity::Breaking => "Breaking",
        SchemaChangeSeverity::NonBreaking => "Non-breaking",
    };
    format!(
        "{severity_label} schema drift ({}) on {target}: {}",
        change.change_kind.as_str(),
        change.details
    )
}

struct SchemaDriftContext {
    connection_id: Uuid,
    previous_snapshot_id: Uuid,
    snapshot_id: Uuid,
    detected_at: Timestamp,
}

struct SchemaChangeBuilder(SchemaChange);

impl SchemaDriftContext {
    fn change(
        &self,
        schema_name: &str,
        table_name: &str,
        change_kind: SchemaChangeKind,
        severity: SchemaChangeSeverity,
        details: String,
    ) -> SchemaChangeBuilder {
        SchemaChangeBuilder(SchemaChange {
            id: Uuid::new_v4(),
            connection_id: self.connection_id,
            previous_snapshot_id: self.previous_snapshot_id,
            snapshot_id: self.snapshot_id,
            schema_name: schema_name.to_owned(),
            table_name: table_name.to_owned(),
            column_name: None,
            change_kind,
            severity,
            status: SchemaChangeStatus::Unresolved,
            previous_native_type: None,
            new_native_type: None,
            previous_logical_type: None,
            new_logical_type: None,
            previous_nullable: None,
            new_nullable: None,
            previous_is_primary_key: None,
            new_is_primary_key: None,
            details,
            affected_policy_ids: Vec::new(),
            affected_policies: Vec::new(),
            detected_at: self.detected_at,
            resolved_by: None,
            resolved_at: None,
            resolution_note: None,
        })
    }
}

impl SchemaChangeBuilder {
    fn column(mut self, column_name: &str) -> Self {
        self.0.column_name = Some(column_name.to_owned());
        self
    }

    fn previous_column(mut self, col: &CatalogColumnDto) -> Self {
        self.0.previous_native_type = Some(col.native_type.clone());
        self.0.previous_logical_type = Some(col.logical_type.clone());
        self.0.previous_nullable = Some(col.nullable);
        self.0.previous_is_primary_key = Some(col.is_primary_key);
        self
    }

    fn new_column(mut self, col: &CatalogColumnDto) -> Self {
        self.0.new_native_type = Some(col.native_type.clone());
        self.0.new_logical_type = Some(col.logical_type.clone());
        self.0.new_nullable = Some(col.nullable);
        self.0.new_is_primary_key = Some(col.is_primary_key);
        self
    }

    fn affected_policies(
        mut self,
        affected_policy_ids: Vec<Uuid>,
        affected_policies: Vec<AffectedPolicyRef>,
    ) -> Self {
        self.0.affected_policy_ids = affected_policy_ids;
        self.0.affected_policies = affected_policies;
        self
    }

    fn build(self) -> SchemaChange {
        self.0
    }
}

/// Compare `previous_tables` against `new_tables` and return all detected [`SchemaChange`] records.
///
/// Pure, deterministic, metadata-only diff (zero raw data samples or PHI).
pub fn compute_schema_drift(
    connection_id: Uuid,
    previous_snapshot_id: Uuid,
    snapshot_id: Uuid,
    previous_tables: &[CatalogTableDto],
    new_tables: &[CatalogTableDto],
    active_policies: &[ActivePolicyContext<'_>],
    detected_at: Timestamp,
) -> Vec<SchemaChange> {
    let prev_map: BTreeMap<(&str, &str), &CatalogTableDto> = previous_tables
        .iter()
        .map(|t| ((t.schema_name.as_str(), t.table_name.as_str()), t))
        .collect();
    let new_map: BTreeMap<(&str, &str), &CatalogTableDto> = new_tables
        .iter()
        .map(|t| ((t.schema_name.as_str(), t.table_name.as_str()), t))
        .collect();

    let policy_index = PolicyLookupIndex::new(active_policies);
    let ctx = SchemaDriftContext {
        connection_id,
        previous_snapshot_id,
        snapshot_id,
        detected_at,
    };
    let mut changes = Vec::new();

    // 1. Removed tables.
    for (&(schema, table), prev_tbl) in &prev_map {
        if !new_map.contains_key(&(schema, table)) {
            let (affected_policy_ids, affected_policies) =
                policy_index.affected_for_table(schema, table);
            changes.push(
                ctx.change(
                    schema,
                    table,
                    SchemaChangeKind::TableRemoved,
                    SchemaChangeSeverity::Breaking,
                    format!(
                        "Table dropped from source (had {} column{})",
                        prev_tbl.columns.len(),
                        if prev_tbl.columns.len() == 1 { "" } else { "s" }
                    ),
                )
                .affected_policies(affected_policy_ids, affected_policies)
                .build(),
            );
        }
    }

    // 2. Added tables.
    for (&(schema, table), new_tbl) in &new_map {
        if !prev_map.contains_key(&(schema, table)) {
            changes.push(
                ctx.change(
                    schema,
                    table,
                    SchemaChangeKind::TableAdded,
                    SchemaChangeSeverity::NonBreaking,
                    format!(
                        "New table discovered ({} column{})",
                        new_tbl.columns.len(),
                        if new_tbl.columns.len() == 1 { "" } else { "s" }
                    ),
                )
                .build(),
            );
        }
    }

    // 3. Matching tables: compare columns and primary keys.
    for (&(schema, table), new_tbl) in &new_map {
        let Some(prev_tbl) = prev_map.get(&(schema, table)) else {
            continue;
        };
        let prev_cols: BTreeMap<&str, &CatalogColumnDto> = prev_tbl
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c))
            .collect();
        let new_cols: BTreeMap<&str, &CatalogColumnDto> = new_tbl
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c))
            .collect();

        // 3a. Removed columns.
        for (&col_name, prev_col) in &prev_cols {
            if !new_cols.contains_key(col_name) {
                let (affected_policy_ids, affected_policies) =
                    policy_index.affected_for_column(schema, table, col_name);
                changes.push(
                    ctx.change(
                        schema,
                        table,
                        SchemaChangeKind::ColumnRemoved,
                        SchemaChangeSeverity::Breaking,
                        format!("Dropped from source (was {})", prev_col.native_type),
                    )
                    .column(col_name)
                    .previous_column(prev_col)
                    .affected_policies(affected_policy_ids, affected_policies)
                    .build(),
                );
            }
        }

        // 3b. Added columns.
        for (&col_name, new_col) in &new_cols {
            if !prev_cols.contains_key(col_name) {
                let label_hint = new_col
                    .classification_label
                    .as_deref()
                    .map(|l| format!(" · {l}"))
                    .unwrap_or_else(|| " · unclassified".to_owned());
                changes.push(
                    ctx.change(
                        schema,
                        table,
                        SchemaChangeKind::ColumnAdded,
                        SchemaChangeSeverity::NonBreaking,
                        format!(
                            "{}, {}{label_hint}",
                            new_col.native_type,
                            nullable_label(new_col.nullable)
                        ),
                    )
                    .column(col_name)
                    .new_column(new_col)
                    .build(),
                );
            }
        }

        // 3c. Modified columns (type, nullability, primary key).
        let mut emitted_column_pk_change = false;
        for (&col_name, new_col) in &new_cols {
            let Some(prev_col) = prev_cols.get(col_name) else {
                continue;
            };
            let type_changed = prev_col.native_type != new_col.native_type
                || prev_col.logical_type != new_col.logical_type;
            let nullability_changed = prev_col.nullable != new_col.nullable;
            let pk_changed = prev_col.is_primary_key != new_col.is_primary_key;
            if !type_changed && !nullability_changed && !pk_changed {
                continue;
            }
            let (affected_policy_ids, affected_policies) =
                policy_index.affected_for_column(schema, table, col_name);

            if type_changed {
                let details = if prev_col.native_type != new_col.native_type {
                    format!(
                        "{} -> {}, {}",
                        prev_col.native_type,
                        new_col.native_type,
                        nullable_label(new_col.nullable)
                    )
                } else {
                    format!(
                        "{} -> {} (logical), {}",
                        prev_col.logical_type,
                        new_col.logical_type,
                        nullable_label(new_col.nullable)
                    )
                };
                changes.push(
                    ctx.change(
                        schema,
                        table,
                        SchemaChangeKind::TypeChanged,
                        SchemaChangeSeverity::Breaking,
                        details,
                    )
                    .column(col_name)
                    .previous_column(prev_col)
                    .new_column(new_col)
                    .affected_policies(affected_policy_ids.clone(), affected_policies.clone())
                    .build(),
                );
            }

            if nullability_changed {
                // Tightening NULL -> NOT NULL on an allow-listed column is breaking.
                let tightening = prev_col.nullable && !new_col.nullable;
                let severity = if tightening && !affected_policy_ids.is_empty() {
                    SchemaChangeSeverity::Breaking
                } else {
                    SchemaChangeSeverity::NonBreaking
                };
                changes.push(
                    ctx.change(
                        schema,
                        table,
                        SchemaChangeKind::NullabilityChanged,
                        severity,
                        format!(
                            "{} -> {} ({})",
                            nullable_label(prev_col.nullable),
                            nullable_label(new_col.nullable),
                            new_col.native_type
                        ),
                    )
                    .column(col_name)
                    .previous_column(prev_col)
                    .new_column(new_col)
                    .affected_policies(affected_policy_ids.clone(), affected_policies.clone())
                    .build(),
                );
            }

            if pk_changed {
                emitted_column_pk_change = true;
                changes.push(
                    ctx.change(
                        schema,
                        table,
                        SchemaChangeKind::PrimaryKeyChanged,
                        SchemaChangeSeverity::Breaking,
                        if new_col.is_primary_key {
                            "Added to primary key".to_owned()
                        } else {
                            "Removed from primary key".to_owned()
                        },
                    )
                    .column(col_name)
                    .previous_column(prev_col)
                    .new_column(new_col)
                    .affected_policies(affected_policy_ids, affected_policies)
                    .build(),
                );
            }
        }

        // 3d. Table-level primary key list change if not already captured at column level.
        if !emitted_column_pk_change && prev_tbl.primary_key != new_tbl.primary_key {
            let (affected_policy_ids, affected_policies) =
                policy_index.affected_for_table(schema, table);
            let prev_pk = if prev_tbl.primary_key.is_empty() {
                "none".to_owned()
            } else {
                prev_tbl.primary_key.join(", ")
            };
            let new_pk = if new_tbl.primary_key.is_empty() {
                "none".to_owned()
            } else {
                new_tbl.primary_key.join(", ")
            };
            changes.push(
                ctx.change(
                    schema,
                    table,
                    SchemaChangeKind::PrimaryKeyChanged,
                    SchemaChangeSeverity::Breaking,
                    format!("Primary key changed: ({prev_pk}) -> ({new_pk})"),
                )
                .affected_policies(affected_policy_ids, affected_policies)
                .build(),
            );
        }
    }

    changes
}

/// Deterministic UUID for the read-only built-in `hipaa-18` rule pack.
pub const BUILTIN_RULE_PACK_HIPAA18_ID: Uuid = Uuid::from_u128(0x201);

/// Deterministic UUID for the read-only built-in `secrets` rule pack.
pub const BUILTIN_RULE_PACK_SECRETS_ID: Uuid = Uuid::from_u128(0x202);

/// Maximum number of persisted custom classification rule packs allowed per server instance.
pub const MAX_CUSTOM_RULE_PACKS: usize = 64;

/// Maximum allowed byte length for a custom classification rule pack name.
const MAX_RULE_PACK_NAME_LEN: usize = 128;

/// Maximum allowed byte length for a custom classification rule pack version.
const MAX_RULE_PACK_VERSION_LEN: usize = 64;

/// Maximum allowed byte length for a custom classification rule pack description.
const MAX_RULE_PACK_DESCRIPTION_LEN: usize = 2048;

/// Maximum allowed rules per custom classification rule pack.
const MAX_RULES_PER_PACK: usize = 256;

/// Maximum allowed byte length for a rule identifier within a custom rule pack.
const MAX_RULE_ID_LEN: usize = 128;

/// Maximum allowed byte length for a rule description within a custom rule pack.
const MAX_RULE_DESCRIPTION_LEN: usize = 1024;

/// Maximum allowed byte length for a user-supplied regex pattern before bounded compilation.
const MAX_RULE_PATTERN_LEN: usize = 2048;

/// Maximum allowed type class entries in `preferred_types` or `required_types` per rule.
const MAX_RULE_TYPE_CLASSES: usize = 16;

/// Returns `true` if `name` collides with a reserved read-only built-in rule pack (`hipaa-18` or
/// `secrets`, compared case-insensitively).
#[must_use]
pub fn is_builtin_rule_pack_name(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed.eq_ignore_ascii_case("hipaa-18") || trimmed.eq_ignore_ascii_case("secrets")
}

/// Returns `true` if `pack_id` refers to one of the read-only built-in rule packs.
#[must_use]
pub const fn is_builtin_rule_pack_id(pack_id: Uuid) -> bool {
    pack_id.as_u128() == BUILTIN_RULE_PACK_HIPAA18_ID.as_u128()
        || pack_id.as_u128() == BUILTIN_RULE_PACK_SECRETS_ID.as_u128()
}

/// Deterministic UUID for built-in preset `HIPAA Safe Harbor DOB Shift`.
pub const BUILTIN_PRESET_HIPAA_DOB_SHIFT_ID: Uuid = Uuid::from_u128(0x301);
/// Deterministic UUID for built-in preset `ZIP3 Safe Harbor`.
pub const BUILTIN_PRESET_ZIP3_SAFE_HARBOR_ID: Uuid = Uuid::from_u128(0x302);
/// Deterministic UUID for built-in preset `Last-4 SSN Redact`.
pub const BUILTIN_PRESET_LAST4_REDACT_ID: Uuid = Uuid::from_u128(0x303);
/// Deterministic UUID for built-in preset `Format-Preserving Token`.
pub const BUILTIN_PRESET_FPE_TOKEN_ID: Uuid = Uuid::from_u128(0x304);
/// Deterministic UUID for built-in preset `Standard Token`.
pub const BUILTIN_PRESET_STANDARD_TOKEN_ID: Uuid = Uuid::from_u128(0x305);
/// Deterministic UUID for built-in preset `Synthetic Full Name`.
pub const BUILTIN_PRESET_FAKE_FULL_NAME_ID: Uuid = Uuid::from_u128(0x306);
/// Deterministic UUID for built-in preset `Synthetic Email`.
pub const BUILTIN_PRESET_FAKE_EMAIL_ID: Uuid = Uuid::from_u128(0x307);
/// Deterministic UUID for built-in preset `Synthetic Unique Email`.
pub const BUILTIN_PRESET_FAKE_UNIQUE_EMAIL_ID: Uuid = Uuid::from_u128(0x308);

/// Maximum number of persisted custom workspace transform presets allowed per server instance.
pub const MAX_CUSTOM_TRANSFORM_PRESETS: usize = 128;

/// Maximum allowed byte length for a transform preset name.
pub const MAX_TRANSFORM_PRESET_NAME_LEN: usize = 128;

/// Maximum allowed byte length for a transform preset description.
const MAX_TRANSFORM_PRESET_DESCRIPTION_LEN: usize = 512;

/// Maximum allowed byte length for an optional logical `key_name` on a transform preset.
const MAX_TRANSFORM_PRESET_KEY_NAME_LEN: usize = 128;

const BUILTIN_TRANSFORM_PRESET_NAMES: &[&str] = &[
    "HIPAA Safe Harbor DOB Shift",
    "ZIP3 Safe Harbor",
    "Last-4 SSN Redact",
    "Format-Preserving Token",
    "Standard Token",
    "Synthetic Full Name",
    "Synthetic Email",
    "Synthetic Unique Email",
];

/// Returns `true` if `preset_id` refers to one of the read-only built-in transform presets.
#[must_use]
pub const fn is_builtin_transform_preset_id(preset_id: Uuid) -> bool {
    matches!(preset_id.as_u128(), 0x301..=0x308)
}

/// Returns `true` if `name` collides with a reserved read-only built-in transform preset name.
#[must_use]
pub fn is_builtin_transform_preset_name(name: &str) -> bool {
    let trimmed = name.trim();
    BUILTIN_TRANSFORM_PRESET_NAMES
        .iter()
        .any(|reserved| trimmed.eq_ignore_ascii_case(reserved))
}

const KEY_NAME_SUPPORTED_ACTIONS_DESC: &str = "`tokenize`, `fake`, `date_shift`, `character_substitution`, and `character_scramble`, `noise`, `categorical`, `custom_categorical`, `random_number`, or `random_timestamp` with `consistent: true`";

fn unsupported_key_name_error(target_desc: &str, action: ColumnAction) -> ServerError {
    ServerError::Validation(format!(
        "{target_desc} `key_name` is only supported for {KEY_NAME_SUPPORTED_ACTIONS_DESC} (got `{}`)",
        action.as_str()
    ))
}

/// Returns `true` when `(action, params)` accepts a logical `key_name` reference.
///
/// In addition to `tokenize`, `fake`, and `date_shift`, `character_scramble`, `noise`,
/// `categorical`, `custom_categorical`, and `random_number` accept a `key_name` only when
/// `transform_params.consistent == Some(true)`.
#[must_use]
pub const fn action_supports_key_name_with_params(
    action: ColumnAction,
    params: Option<&TransformParams>,
) -> bool {
    match action {
        ColumnAction::Tokenize
        | ColumnAction::IntegerKey
        | ColumnAction::Fake
        | ColumnAction::DateShift
        | ColumnAction::CharacterSubstitution => true,
        ColumnAction::CharacterScramble
        | ColumnAction::Noise
        | ColumnAction::Categorical
        | ColumnAction::CustomCategorical
        | ColumnAction::RandomNumber
        | ColumnAction::RandomBoolean
        | ColumnAction::RandomTimestamp
        | ColumnAction::Continuous
        | ColumnAction::EventTimestamps
        | ColumnAction::Geo => match params {
            Some(p) => matches!(p.consistent, Some(true)),
            None => false,
        },
        _ => false,
    }
}

/// Whether `action` requires a non-empty `key_name` reference.
#[must_use]
pub const fn action_requires_key_name(action: ColumnAction) -> bool {
    matches!(
        action,
        ColumnAction::CharacterSubstitution | ColumnAction::IntegerKey
    )
}

fn validate_required_key_name(
    target_desc: &str,
    action: ColumnAction,
    key_name: Option<&str>,
) -> Result<()> {
    if action_requires_key_name(action) && key_name.is_none_or(|key| key.trim().is_empty()) {
        return Err(ServerError::Validation(format!(
            "{target_desc} action `{}` requires a non-empty `key_name`",
            action.as_str(),
        )));
    }
    Ok(())
}

/// Build the read-only built-in [`TransformPresetRecord`] entries returned alongside custom
/// presets by `GET /api/transform-presets`.
#[must_use]
pub fn builtin_transform_presets() -> Vec<TransformPresetRecord> {
    let epoch = Timestamp::UNIX_EPOCH;
    vec![
        TransformPresetRecord {
            id: BUILTIN_PRESET_HIPAA_DOB_SHIFT_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: "HIPAA Safe Harbor DOB Shift".to_owned(),
            description: "Entity-consistent ±90 day date shift with HIPAA age > 89 top-coding."
                .to_owned(),
            action: ColumnAction::DateShift,
            key_name: None,
            transform_params: Some(TransformParams {
                max_days: Some(90),
                generalize_over_89: Some(true),
                ..TransformParams::default()
            }),
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
        TransformPresetRecord {
            id: BUILTIN_PRESET_ZIP3_SAFE_HARBOR_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: "ZIP3 Safe Harbor".to_owned(),
            description:
                "Truncate US postal codes to 3 digits with low-population prefixes mapped to 000."
                    .to_owned(),
            action: ColumnAction::Generalize,
            key_name: None,
            transform_params: Some(TransformParams {
                mode: Some(GeneralizeMode::Zip3SafeHarbor),
                ..TransformParams::default()
            }),
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
        TransformPresetRecord {
            id: BUILTIN_PRESET_LAST4_REDACT_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: "Last-4 SSN Redact".to_owned(),
            description: "Mask characters with '*' while preserving the trailing 4 characters."
                .to_owned(),
            action: ColumnAction::Redact,
            key_name: None,
            transform_params: Some(TransformParams {
                mask_char: Some("*".to_owned()),
                keep_last: Some(4),
                ..TransformParams::default()
            }),
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
        TransformPresetRecord {
            id: BUILTIN_PRESET_FPE_TOKEN_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: "Format-Preserving Token".to_owned(),
            description:
                "Deterministic Feistel FPE tokenization preserving string length and punctuation."
                    .to_owned(),
            action: ColumnAction::Tokenize,
            key_name: None,
            transform_params: Some(TransformParams {
                format_preserving: Some(true),
                ..TransformParams::default()
            }),
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
        TransformPresetRecord {
            id: BUILTIN_PRESET_STANDARD_TOKEN_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: "Standard Token".to_owned(),
            description: "Deterministic HMAC-SHA256 tokenization.".to_owned(),
            action: ColumnAction::Tokenize,
            key_name: None,
            transform_params: Some(TransformParams {
                format_preserving: Some(false),
                ..TransformParams::default()
            }),
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
        TransformPresetRecord {
            id: BUILTIN_PRESET_FAKE_FULL_NAME_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: "Synthetic Full Name".to_owned(),
            description: "Entity-consistent synthetic full name generator.".to_owned(),
            action: ColumnAction::Fake,
            key_name: None,
            transform_params: Some(TransformParams {
                kind: Some(FakeKind::FullName),
                ..TransformParams::default()
            }),
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
        TransformPresetRecord {
            id: BUILTIN_PRESET_FAKE_EMAIL_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: "Synthetic Email".to_owned(),
            description: "Entity-consistent synthetic @synthetic.invalid email generator."
                .to_owned(),
            action: ColumnAction::Fake,
            key_name: None,
            transform_params: Some(TransformParams {
                kind: Some(FakeKind::Email),
                ..TransformParams::default()
            }),
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
        TransformPresetRecord {
            id: BUILTIN_PRESET_FAKE_UNIQUE_EMAIL_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: "Synthetic Unique Email".to_owned(),
            description:
                "Deterministic UUID-based synthetic email generator safe for UNIQUE columns."
                    .to_owned(),
            action: ColumnAction::Fake,
            key_name: None,
            transform_params: Some(TransformParams {
                kind: Some(FakeKind::UniqueEmail),
                ..TransformParams::default()
            }),
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
    ]
}

/// Returns `true` if `params` (or any nested semi-structured / regex sub-rule) specifies
/// a table-scoped `consistent_with` column binding.
#[must_use]
pub fn transform_params_has_consistent_with(params: &TransformParams) -> bool {
    if params.consistent_with.is_some() {
        return true;
    }
    if params.path_rules.as_ref().is_some_and(|rules| {
        rules.iter().any(|rule| {
            rule.transform_params
                .as_deref()
                .is_some_and(transform_params_has_consistent_with)
        })
    }) {
        return true;
    }
    if params.index_rules.as_ref().is_some_and(|rules| {
        rules.iter().any(|rule| {
            rule.transform_params
                .as_deref()
                .is_some_and(transform_params_has_consistent_with)
        })
    }) {
        return true;
    }
    if params
        .default_rule
        .as_deref()
        .and_then(|rule| rule.transform_params.as_deref())
        .is_some_and(transform_params_has_consistent_with)
    {
        return true;
    }
    params.regex_rules.as_ref().is_some_and(|rules| {
        rules.iter().any(|rule| {
            rule.groups.iter().any(|group| {
                group
                    .transform_params
                    .as_deref()
                    .is_some_and(transform_params_has_consistent_with)
            })
        })
    })
}

/// Returns `true` if `action` (together with `params`) supports a table-scoped `consistent_with`
/// column binding.
#[must_use]
pub fn action_supports_consistent_with(
    action: ColumnAction,
    params: Option<&TransformParams>,
) -> bool {
    match action {
        ColumnAction::DateShift | ColumnAction::Fake => true,
        ColumnAction::CharacterScramble
        | ColumnAction::Noise
        | ColumnAction::Categorical
        | ColumnAction::CustomCategorical
        | ColumnAction::RandomNumber
        | ColumnAction::RandomBoolean
        | ColumnAction::RandomTimestamp
        | ColumnAction::Continuous
        | ColumnAction::EventTimestamps
        | ColumnAction::Geo => params.is_some_and(|p| p.consistent == Some(true)),
        _ => false,
    }
}

/// Returns `true` if `params` (or any nested `path_rules` / `regex_rules` sub-rule) contains
/// a table-scoped `partition_by` column binding.
#[must_use]
pub fn transform_params_has_partition_by(params: &TransformParams) -> bool {
    if params
        .partition_by
        .as_ref()
        .is_some_and(|cols| !cols.is_empty())
    {
        return true;
    }
    if params.path_rules.as_ref().is_some_and(|rules| {
        rules.iter().any(|rule| {
            rule.transform_params
                .as_deref()
                .is_some_and(transform_params_has_partition_by)
        })
    }) {
        return true;
    }
    if params.index_rules.as_ref().is_some_and(|rules| {
        rules.iter().any(|rule| {
            rule.transform_params
                .as_deref()
                .is_some_and(transform_params_has_partition_by)
        })
    }) {
        return true;
    }
    if params
        .default_rule
        .as_deref()
        .and_then(|rule| rule.transform_params.as_deref())
        .is_some_and(transform_params_has_partition_by)
    {
        return true;
    }
    if params
        .element_rule
        .as_deref()
        .and_then(|rule| rule.transform_params.as_deref())
        .is_some_and(transform_params_has_partition_by)
    {
        return true;
    }
    params.regex_rules.as_ref().is_some_and(|rules| {
        rules.iter().any(|rule| {
            rule.groups.iter().any(|group| {
                group
                    .transform_params
                    .as_deref()
                    .is_some_and(transform_params_has_partition_by)
            })
        })
    })
}

/// Clone `params` with any top-level or nested table-scoped column bindings (`consistent_with`,
/// `partition_by`) removed, returning `None` if the resulting [`TransformParams`] is empty.
#[must_use]
pub fn strip_consistent_with_from_params(
    params: Option<&TransformParams>,
) -> Option<TransformParams> {
    let params = params?;
    let mut cleaned = params.clone();
    cleaned.consistent_with = None;
    cleaned.partition_by = None;
    if let Some(rules) = cleaned.path_rules.as_mut() {
        for rule in rules {
            rule.transform_params =
                strip_consistent_with_from_params(rule.transform_params.as_deref()).map(Box::new);
        }
    }
    if let Some(rules) = cleaned.index_rules.as_mut() {
        for rule in rules {
            rule.transform_params =
                strip_consistent_with_from_params(rule.transform_params.as_deref()).map(Box::new);
        }
    }
    if let Some(def) = cleaned.default_rule.as_mut() {
        def.transform_params =
            strip_consistent_with_from_params(def.transform_params.as_deref()).map(Box::new);
    }
    if let Some(elem) = cleaned.element_rule.as_mut() {
        elem.transform_params =
            strip_consistent_with_from_params(elem.transform_params.as_deref()).map(Box::new);
    }
    if let Some(rules) = cleaned.regex_rules.as_mut() {
        for rule in rules {
            for group in &mut rule.groups {
                group.transform_params =
                    strip_consistent_with_from_params(group.transform_params.as_deref())
                        .map(Box::new);
            }
        }
    }
    (!cleaned.is_empty()).then_some(cleaned)
}

/// Apply a workspace preset's `transform_params` onto a target column rule without ever copying
/// legacy table-scoped bindings (`consistent_with`, `partition_by`) from the preset, while
/// preserving the target column's existing bindings when `action` and the preset parameters
/// support them.
#[must_use]
pub fn apply_preset_params_preserving_consistent_with(
    action: ColumnAction,
    preset_params: Option<&TransformParams>,
    existing_params: Option<&TransformParams>,
) -> Option<TransformParams> {
    let mut next = strip_consistent_with_from_params(preset_params);
    let existing_binding = existing_params
        .and_then(|p| p.consistent_with.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(binding) = existing_binding
        && action_supports_consistent_with(action, next.as_ref())
    {
        let target = next.get_or_insert_with(TransformParams::default);
        target.consistent_with = Some(binding.to_owned());
    }
    if matches!(
        action,
        ColumnAction::Categorical | ColumnAction::Continuous | ColumnAction::EventTimestamps
    ) && let Some(existing_partitions) = existing_params.and_then(|p| p.partition_by.as_ref())
    {
        let cleaned_partitions: Vec<String> = existing_partitions
            .iter()
            .map(|c| c.trim().to_owned())
            .filter(|c| !c.is_empty())
            .collect();
        if !cleaned_partitions.is_empty() {
            let target = next.get_or_insert_with(TransformParams::default);
            target.partition_by = Some(cleaned_partitions);
        }
    }
    next.filter(|p| !p.is_empty())
}

/// Compare two transform preset configurations for baseline equality, normalizing empty
/// `key_name` strings, empty [`TransformParams`] structs, and table-scoped `consistent_with`
/// bindings.
#[must_use]
pub fn transform_preset_config_matches(
    lhs_action: ColumnAction,
    lhs_key_name: Option<&str>,
    lhs_params: Option<&TransformParams>,
    rhs_action: ColumnAction,
    rhs_key_name: Option<&str>,
    rhs_params: Option<&TransformParams>,
) -> bool {
    let lhs_key = lhs_key_name.map(str::trim).filter(|s| !s.is_empty());
    let rhs_key = rhs_key_name.map(str::trim).filter(|s| !s.is_empty());
    let lhs_p = strip_consistent_with_from_params(lhs_params);
    let rhs_p = strip_consistent_with_from_params(rhs_params);
    lhs_action == rhs_action && lhs_key == rhs_key && lhs_p == rhs_p
}

/// Validate a custom workspace transform preset before persisting.
///
/// # Errors
/// Returns [`ServerError::Conflict`] if `name` collides with a built-in preset, or
/// [`ServerError::Validation`] if name/description/key_name lengths or `transform_params` bounds
/// are invalid.
pub fn validate_custom_transform_preset(
    name: &str,
    description: &str,
    action: ColumnAction,
    key_name: Option<&str>,
    transform_params: Option<&TransformParams>,
) -> Result<()> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() || trimmed_name.len() > MAX_TRANSFORM_PRESET_NAME_LEN {
        return Err(ServerError::Validation(format!(
            "transform preset name must be between 1 and {MAX_TRANSFORM_PRESET_NAME_LEN} bytes"
        )));
    }
    if is_builtin_transform_preset_name(trimmed_name) {
        return Err(ServerError::Conflict(format!(
            "transform preset name `{trimmed_name}` is reserved for a read-only built-in preset"
        )));
    }
    if description.len() > MAX_TRANSFORM_PRESET_DESCRIPTION_LEN {
        return Err(ServerError::Validation(format!(
            "transform preset description exceeds maximum of {MAX_TRANSFORM_PRESET_DESCRIPTION_LEN} bytes"
        )));
    }
    validate_required_key_name("transform preset", action, key_name)?;
    if let Some(key) = key_name {
        if !action_supports_key_name_with_params(action, transform_params) {
            return Err(unsupported_key_name_error("transform preset", action));
        }
        if key.len() > MAX_TRANSFORM_PRESET_KEY_NAME_LEN {
            return Err(ServerError::Validation(format!(
                "transform preset `key_name` exceeds maximum of {MAX_TRANSFORM_PRESET_KEY_NAME_LEN} bytes"
            )));
        }
    }
    if let Some(params) = transform_params {
        if transform_params_has_consistent_with(params) {
            return Err(ServerError::Validation(
                "workspace transform presets cannot store table-scoped `consistent_with` column bindings"
                    .to_owned(),
            ));
        }
        if transform_params_has_partition_by(params) {
            return Err(ServerError::Validation(
                "workspace transform presets cannot store table-scoped `partition_by` column bindings"
                    .to_owned(),
            ));
        }
        validate_transform_params(action, params, None, None, "transform preset")?;
    } else if matches!(
        action,
        ColumnAction::JsonMask | ColumnAction::XmlMask | ColumnAction::HtmlMask
    ) {
        return Err(ServerError::Validation(format!(
            "transform preset action `{}` requires `transform_params.path_rules` with at least one path rule",
            action.as_str()
        )));
    } else if action == ColumnAction::CsvMask {
        return Err(ServerError::Validation(
            "transform preset action `csv_mask` requires `transform_params` with at least one `index_rules` entry or a `default_rule`".to_owned(),
        ));
    } else if action == ColumnAction::RegexMask {
        return Err(ServerError::Validation(
            "transform preset action `regex_mask` requires `transform_params.regex_rules` with at least one regex rule".to_owned(),
        ));
    } else if action == ColumnAction::FindAndReplace {
        return Err(ServerError::Validation(
            "transform preset action `find_and_replace` requires non-empty `transform_params.find`"
                .to_owned(),
        ));
    } else if action == ColumnAction::CustomCategorical {
        return Err(ServerError::Validation(
            "transform preset action `custom_categorical` requires `transform_params.values` with at least one category value".to_owned(),
        ));
    } else if action == ColumnAction::RandomNumber {
        return Err(ServerError::Validation(
            "transform preset action `random_number` requires `transform_params.min` and `transform_params.max` with min < max".to_owned(),
        ));
    } else if action == ColumnAction::RandomTimestamp {
        return Err(ServerError::Validation(
            "transform preset action `random_timestamp` requires `transform_params.start_timestamp` and `transform_params.end_timestamp` with start_timestamp < end_timestamp".to_owned(),
        ));
    } else if action == ColumnAction::ArrayMap {
        return Err(ServerError::Validation(
            "transform preset action `array_map` requires `transform_params.element_rule`"
                .to_owned(),
        ));
    } else if action == ColumnAction::Template {
        return Err(ServerError::Validation(
            "transform preset action `template` requires `transform_params.template`".to_owned(),
        ));
    } else if action == ColumnAction::Algebraic {
        return Err(ServerError::Validation(
            "transform preset action `algebraic` requires `transform_params.expression`".to_owned(),
        ));
    } else if action == ColumnAction::CrossTableSum {
        return Err(ServerError::Validation(
            "transform preset action `cross_table_sum` requires `transform_params.child_table` and `transform_params.child_column`".to_owned(),
        ));
    }
    Ok(())
}

/// Build the read-only built-in [`ClassificationRulePackRecord`] entries (`hipaa-18` and
/// `secrets`) returned alongside custom packs by `GET /api/classification-rules`.
#[must_use]
pub fn builtin_classification_rule_packs() -> Vec<ClassificationRulePackRecord> {
    let epoch = Timestamp::UNIX_EPOCH;
    let hipaa = RulePack::hipaa_18();
    let secrets = RulePack::secrets();
    vec![
        ClassificationRulePackRecord {
            id: BUILTIN_RULE_PACK_HIPAA18_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: hipaa.name,
            version: hipaa.version,
            description: hipaa.description,
            rules: hipaa.rules,
            enabled: true,
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
        ClassificationRulePackRecord {
            id: BUILTIN_RULE_PACK_SECRETS_ID,
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            name: secrets.name,
            version: secrets.version,
            description: secrets.description,
            rules: secrets.rules,
            enabled: true,
            built_in: true,
            created_by: None,
            updated_by: None,
            created_at: epoch,
            updated_at: epoch,
        },
    ]
}

/// Validate a custom [`RulePack`] using `unbak-classify`'s bounded regex compiler
/// ([`RulePack::compile`]) and score/length/naming invariants.
///
/// Returns `ServerError::Conflict` if `pack.name` collides with a built-in pack (`hipaa-18` or
/// `secrets`), or `ServerError::BadRequest` with the failing rule ID when any field length, rule
/// count, regex pattern, regex size bound (64 KiB NFA/DFA), or score bound (`base_score` in
/// `0.0..=1.0`, `type_match_bonus` in `0.0..=0.5`) is violated.
pub fn validate_custom_rule_pack(pack: &RulePack) -> Result<()> {
    let name = pack.name.trim();
    if name.is_empty() || pack.name.len() > MAX_RULE_PACK_NAME_LEN {
        return Err(ServerError::BadRequest(format!(
            "rule pack name must be between 1 and {MAX_RULE_PACK_NAME_LEN} bytes"
        )));
    }
    if is_builtin_rule_pack_name(name) {
        return Err(ServerError::Conflict(format!(
            "rule pack name `{name}` is reserved for a read-only built-in pack"
        )));
    }
    let version = pack.version.trim();
    if version.is_empty() || pack.version.len() > MAX_RULE_PACK_VERSION_LEN {
        return Err(ServerError::BadRequest(format!(
            "rule pack version must be between 1 and {MAX_RULE_PACK_VERSION_LEN} bytes"
        )));
    }
    if pack.description.len() > MAX_RULE_PACK_DESCRIPTION_LEN {
        return Err(ServerError::BadRequest(format!(
            "rule pack description exceeds maximum of {MAX_RULE_PACK_DESCRIPTION_LEN} bytes"
        )));
    }
    if pack.rules.is_empty() {
        return Err(ServerError::BadRequest(
            "rule pack must contain at least one rule".to_owned(),
        ));
    }
    if pack.rules.len() > MAX_RULES_PER_PACK {
        return Err(ServerError::BadRequest(format!(
            "rule pack exceeds maximum of {MAX_RULES_PER_PACK} rules"
        )));
    }

    let mut seen_ids = BTreeSet::new();
    for (idx, rule) in pack.rules.iter().enumerate() {
        let rule_id = rule.id.trim();
        if rule_id.is_empty() || rule.id.len() > MAX_RULE_ID_LEN {
            return Err(ServerError::BadRequest(format!(
                "rule at index {idx} must have a rule id between 1 and {MAX_RULE_ID_LEN} bytes"
            )));
        }
        if !seen_ids.insert(rule_id.to_ascii_lowercase()) {
            return Err(ServerError::BadRequest(format!(
                "duplicate rule id `{rule_id}` in rule pack"
            )));
        }
        if rule.description.len() > MAX_RULE_DESCRIPTION_LEN {
            return Err(ServerError::BadRequest(format!(
                "rule `{rule_id}` description exceeds maximum of {MAX_RULE_DESCRIPTION_LEN} bytes"
            )));
        }
        let pattern = rule.name_pattern.trim();
        if pattern.is_empty() {
            return Err(ServerError::BadRequest(format!(
                "rule `{rule_id}` must specify a non-empty name_pattern"
            )));
        }
        if rule.name_pattern.len() > MAX_RULE_PATTERN_LEN {
            return Err(ServerError::BadRequest(format!(
                "rule `{rule_id}` name_pattern exceeds maximum of {MAX_RULE_PATTERN_LEN} bytes"
            )));
        }
        if rule.preferred_types.len() > MAX_RULE_TYPE_CLASSES
            || rule.required_types.len() > MAX_RULE_TYPE_CLASSES
        {
            return Err(ServerError::BadRequest(format!(
                "rule `{rule_id}` exceeds maximum of {MAX_RULE_TYPE_CLASSES} type class entries"
            )));
        }
        if !rule.base_score.is_finite() || !(0.0..=1.0).contains(&rule.base_score) {
            return Err(ServerError::BadRequest(format!(
                "rule `{rule_id}` has invalid base_score: must be finite and within 0.0..=1.0"
            )));
        }
        if !rule.type_match_bonus.is_finite() || !(0.0..=0.5).contains(&rule.type_match_bonus) {
            return Err(ServerError::BadRequest(format!(
                "rule `{rule_id}` has invalid type_match_bonus: must be finite and within 0.0..=0.5"
            )));
        }
        if let Some(ref raw_preset_id) = rule.recommended_preset_id {
            let trimmed = raw_preset_id.trim();
            if Uuid::parse_str(trimmed).is_err() {
                return Err(ServerError::BadRequest(format!(
                    "rule `{rule_id}` has invalid recommended_preset_id: must be a valid UUID"
                )));
            }
        }
    }

    pack.compile().map_err(|err| match err {
        unbak_classify::ClassifyError::InvalidRulePattern { rule_id, reason } => {
            ServerError::BadRequest(format!(
                "invalid regex pattern for rule `{rule_id}`: {reason}"
            ))
        }
        unbak_classify::ClassifyError::InvalidConfig { reason } => {
            ServerError::BadRequest(format!("invalid rule pack configuration: {reason}"))
        }
    })?;

    Ok(())
}

/// Validate that every `recommended_preset_id` referenced by `rules` resolves to an existing
/// workspace [`TransformPresetRecord`] (either built-in or custom) and canonicalize the UUID
/// strings in place.
///
/// # Errors
///
/// Returns `ServerError::BadRequest` if any `recommended_preset_id` is not a valid UUID or does
/// not match an existing workspace transform preset.
pub fn validate_rule_pack_preset_references(
    rules: &mut [unbak_classify::ColumnRule],
    custom_presets: &BTreeMap<Uuid, TransformPresetRecord>,
) -> Result<()> {
    let builtin_ids: BTreeSet<Uuid> = builtin_transform_presets()
        .into_iter()
        .map(|p| p.id)
        .collect();
    for rule in rules {
        let Some(ref raw_preset_id) = rule.recommended_preset_id else {
            continue;
        };
        let rule_id = rule.id.trim();
        let preset_uuid = Uuid::parse_str(raw_preset_id.trim()).map_err(|_| {
            ServerError::BadRequest(format!(
                "rule `{rule_id}` has invalid recommended_preset_id: must be a valid UUID"
            ))
        })?;
        if !builtin_ids.contains(&preset_uuid) && !custom_presets.contains_key(&preset_uuid) {
            return Err(ServerError::BadRequest(format!(
                "rule `{rule_id}` references unknown transform preset `{preset_uuid}`"
            )));
        }
        rule.recommended_preset_id = Some(preset_uuid.to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        PathRuleParam, PolicyColumnRule, PolicyRowRule, PolicyTableRule, RowColumnOverride,
        RowColumnOverrideSpec, TransformParams,
    };
    use serde_json::json;

    fn single_col_policy(
        classification: Option<ClassificationLabel>,
        action: ColumnAction,
    ) -> PolicyDefinition {
        PolicyDefinition {
            subsetting: None,
            tables: vec![PolicyTableRule {
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                schema_name: "dbo".to_owned(),
                table_name: "patients".to_owned(),
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "col_a".to_owned(),
                    output_name: None,
                    classification,
                    action,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: vec![],
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        }
    }

    #[test]
    fn lower_env_requires_classification_and_forbids_keep_on_sensitive_labels() {
        // Unclassified column rejected in lower-env.
        let unclassified = single_col_policy(None, ColumnAction::Tokenize);
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &unclassified),
            Err(ServerError::Validation(_))
        ));

        // PhiDirect, Secret, and FreeTextPossiblePhi cannot be kept in lower-env.
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::Secret,
            ClassificationLabel::FreeTextPossiblePhi,
        ] {
            let keep_def = single_col_policy(Some(label), ColumnAction::Keep);
            assert!(
                matches!(
                    validate_policy_definition(PolicyEnvironment::LowerEnv, &keep_def),
                    Err(ServerError::Validation(_))
                ),
                "expected lower-env to reject keep on {}",
                label.as_str()
            );

            // Row rule override attempting to restore Keep, Cast, or Generalize is also rejected.
            for forbidden_override in [
                ColumnAction::Keep,
                ColumnAction::Cast,
                ColumnAction::Generalize,
            ] {
                let mut row_override_def = single_col_policy(Some(label), ColumnAction::Null);
                let mut overrides = BTreeMap::new();
                overrides.insert(
                    "col_a".to_owned(),
                    RowColumnOverride::from(forbidden_override),
                );
                row_override_def.tables[0].rows.push(PolicyRowRule {
                    exclude_when: None,
                    when: Some("flag = 1".to_owned()),
                    column_overrides: overrides,
                });
                assert!(
                    matches!(
                        validate_policy_definition(PolicyEnvironment::LowerEnv, &row_override_def),
                        Err(ServerError::Validation(_))
                    ),
                    "expected lower-env to reject `{}` override on {}",
                    forbidden_override.as_str(),
                    label.as_str()
                );
            }

            // Cast and Generalize are also forbidden directly on PhiDirect, Secret, and FreeTextPossiblePhi.
            for forbidden_action in [ColumnAction::Cast, ColumnAction::Generalize] {
                let forbidden_def = single_col_policy(Some(label), forbidden_action);
                assert!(
                    matches!(
                        validate_policy_definition(PolicyEnvironment::LowerEnv, &forbidden_def),
                        Err(ServerError::Validation(_))
                    ),
                    "expected lower-env to reject `{}` on {}",
                    forbidden_action.as_str(),
                    label.as_str()
                );
            }

            // Safe de-id actions remain permitted.
            for safe_action in [
                ColumnAction::Drop,
                ColumnAction::Null,
                ColumnAction::Tokenize,
                ColumnAction::Fake,
                ColumnAction::DateShift,
            ] {
                let safe_def = single_col_policy(Some(label), safe_action);
                validate_policy_definition(PolicyEnvironment::LowerEnv, &safe_def)
                    .expect("safe de-id action allowed in lower-env");
            }
        }

        // Generalize remains permitted on PhiQuasi in lower-env.
        let quasi_gen = single_col_policy(
            Some(ClassificationLabel::PhiQuasi),
            ColumnAction::Generalize,
        );
        validate_policy_definition(PolicyEnvironment::LowerEnv, &quasi_gen)
            .expect("phi.quasi generalize allowed in lower-env");

        // Redact is forbidden on Secret (directly and via row override), but permitted on
        // PhiDirect and FreeTextPossiblePhi.
        let secret_redact =
            single_col_policy(Some(ClassificationLabel::Secret), ColumnAction::Redact);
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &secret_redact),
            Err(ServerError::Validation(_))
        ));
        let mut secret_override_redact =
            single_col_policy(Some(ClassificationLabel::Secret), ColumnAction::Null);
        secret_override_redact.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("flag = 1".to_owned()),
            column_overrides: BTreeMap::from([(
                "col_a".to_owned(),
                RowColumnOverride::from(ColumnAction::Redact),
            )]),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &secret_override_redact),
            Err(ServerError::Validation(_))
        ));
        validate_policy_definition(
            PolicyEnvironment::LowerEnv,
            &single_col_policy(Some(ClassificationLabel::PhiDirect), ColumnAction::Redact),
        )
        .expect("redact allowed on phi.direct");
        validate_policy_definition(
            PolicyEnvironment::LowerEnv,
            &single_col_policy(
                Some(ClassificationLabel::FreeTextPossiblePhi),
                ColumnAction::Redact,
            ),
        )
        .expect("redact allowed on free_text_possible_phi");

        // Row override targeting an unlisted column or a dropped column is rejected.
        let mut unlisted_override =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        unlisted_override.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("status == 'active'".to_owned()),
            column_overrides: BTreeMap::from([(
                "unlisted_ssn".to_owned(),
                RowColumnOverride::from(ColumnAction::Keep),
            )]),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &unlisted_override),
            Err(ServerError::Validation(_))
        ));

        let mut dropped_override =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Drop);
        dropped_override.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("status == 'active'".to_owned()),
            column_overrides: BTreeMap::from([(
                "col_a".to_owned(),
                RowColumnOverride::from(ColumnAction::Null),
            )]),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &dropped_override),
            Err(ServerError::Validation(_))
        ));

        // Row override using `drop` action is rejected (matches PolicyCompiler).
        let mut drop_action_override =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        drop_action_override.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("status == 'active'".to_owned()),
            column_overrides: BTreeMap::from([(
                "col_a".to_owned(),
                RowColumnOverride::from(ColumnAction::Drop),
            )]),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &drop_action_override),
            Err(ServerError::Validation(_))
        ));
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::ProdAnalytics, &drop_action_override),
            Err(ServerError::Validation(_))
        ));

        // Catalog classification cross-check rejects conflicts/downgrades and resolves missing
        // caller-supplied labels.
        let catalog = BTreeMap::from([(
            ("dbo".to_owned(), "patients".to_owned(), "col_a".to_owned()),
            ClassificationLabel::PhiDirect,
        )]);
        let catalog_lookup = |schema: &str, table: &str, column: &str| {
            catalog
                .get(&(schema.to_owned(), table.to_owned(), column.to_owned()))
                .copied()
        };
        let downgraded = single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        assert!(matches!(
            validate_policy_definition_with_lookup(
                PolicyEnvironment::LowerEnv,
                &downgraded,
                catalog_lookup
            ),
            Err(ServerError::Validation(_))
        ));
        let omitted_keep = single_col_policy(None, ColumnAction::Keep);
        assert!(matches!(
            validate_policy_definition_with_lookup(
                PolicyEnvironment::LowerEnv,
                &omitted_keep,
                catalog_lookup
            ),
            Err(ServerError::Validation(_))
        ));
        let omitted_tokenize = single_col_policy(None, ColumnAction::Tokenize);
        validate_policy_definition_with_lookup(
            PolicyEnvironment::LowerEnv,
            &omitted_tokenize,
            catalog_lookup,
        )
        .expect("catalog label resolves omitted classification when action is valid");
        // Public column may be kept in lower-env.
        let public_keep = single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        validate_policy_definition(PolicyEnvironment::LowerEnv, &public_keep)
            .expect("public keep allowed");
    }

    #[test]
    fn validate_policy_definition_with_lookup_skips_prod_analytics_and_checks_lower_env() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let prod_calls = AtomicUsize::new(0);
        let prod_policy = single_col_policy(None, ColumnAction::Keep);
        validate_policy_definition_with_lookup(
            PolicyEnvironment::ProdAnalytics,
            &prod_policy,
            |_, _, _| {
                prod_calls.fetch_add(1, Ordering::Relaxed);
                Some(ClassificationLabel::PhiDirect)
            },
        )
        .expect("prod-analytics allows unclassified keep without consulting catalog");
        assert_eq!(
            prod_calls.load(Ordering::Relaxed),
            0,
            "ProdAnalytics must never invoke catalog_lookup"
        );

        let lower_calls = AtomicUsize::new(0);
        let conflict_policy =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        assert!(matches!(
            validate_policy_definition_with_lookup(
                PolicyEnvironment::LowerEnv,
                &conflict_policy,
                |schema, table, col| {
                    lower_calls.fetch_add(1, Ordering::Relaxed);
                    assert_eq!((schema, table, col), ("dbo", "patients", "col_a"));
                    Some(ClassificationLabel::PhiDirect)
                },
            ),
            Err(ServerError::Validation(_))
        ));
        assert_eq!(lower_calls.load(Ordering::Relaxed), 1);

        let omitted_tokenize = single_col_policy(None, ColumnAction::Tokenize);
        validate_policy_definition_with_lookup(
            PolicyEnvironment::LowerEnv,
            &omitted_tokenize,
            |schema, table, col| {
                lower_calls.fetch_add(1, Ordering::Relaxed);
                if (schema, table, col) == ("dbo", "patients", "col_a") {
                    Some(ClassificationLabel::PhiDirect)
                } else {
                    None
                }
            },
        )
        .expect("borrowed lookup resolves omitted classification");
        assert_eq!(lower_calls.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn duckdb_views_reject_sql_injection_and_quote_identifiers() {
        let valid = render_duckdb_views_sql(
            "lake-1",
            "s3://synthetic-lake/warehouse",
            &[("dbo".to_owned(), "patients".to_owned())],
        )
        .expect("valid duckdb views");
        assert!(valid.contains("CREATE OR REPLACE VIEW \"dbo_patients\" AS"));
        assert!(valid.contains(
            "iceberg_scan('s3://synthetic-lake/warehouse/dbo_patients/metadata/v1.metadata.json')"
        ));

        // Escapes single quotes inside allowed URL safely.
        let quoted = render_duckdb_views_sql(
            "lake-1",
            "s3://bucket/o'hara",
            &[("dbo".to_owned(), "patients".to_owned())],
        )
        .expect("escaped quote");
        assert!(quoted.contains("s3://bucket/o''hara/dbo_patients"));

        // Rejects SQL injection in table name, schema name, and base URL.
        assert!(
            render_duckdb_views_sql(
                "lake-1",
                "s3://bucket/wh",
                &[("dbo".to_owned(), "patients; DROP TABLE x".to_owned())]
            )
            .is_err()
        );
        assert!(
            render_duckdb_views_sql(
                "lake-1",
                "s3://bucket/wh\nDROP TABLE x",
                &[("dbo".to_owned(), "patients".to_owned())]
            )
            .is_err()
        );
        assert!(
            render_duckdb_views_sql(
                "lake-1",
                "javascript://evil",
                &[("dbo".to_owned(), "patients".to_owned())]
            )
            .is_err()
        );
    }

    #[test]
    fn config_rejects_inline_credential_keys_at_any_depth() {
        reject_credential_keys_in_config(&json!({
            "bucket": "synthetic-baks",
            "region": "us-east-1",
            "nested": { "prefix": "backups/" }
        }))
        .expect("safe config allowed");

        for bad in [
            json!({"password": "x"}),
            json!({"auth": {"sas_token": "x"}}),
            json!({"tls": {"private-key": "x"}}),
            json!({"items": [{"api_key": "x"}]}),
            json!({"clientSecret": "x"}),
        ] {
            let err = reject_credential_keys_in_config(&bad)
                .expect_err("credential key must be rejected");
            // Ensure error message never contains the value.
            assert!(!err.to_string().contains(": \"x\""));
        }
    }

    #[test]
    fn policy_validation_sql_ident_and_empty_duckdb_views_cover_all_error_paths() {
        // Empty tables rejected.
        assert!(
            validate_policy_definition(
                PolicyEnvironment::ProdAnalytics,
                &PolicyDefinition {
                    tables: vec![],
                    subsetting: None,
                    virtual_foreign_keys: Vec::new(),
                }
            )
            .is_err()
        );

        // Empty schema/table name rejected.
        let mut empty_table_name =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        empty_table_name.tables[0].table_name = "  ".to_owned();
        assert!(
            validate_policy_definition(PolicyEnvironment::ProdAnalytics, &empty_table_name)
                .is_err()
        );

        // Duplicate tables rejected.
        let mut dup_tables =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        dup_tables.tables.push(dup_tables.tables[0].clone());
        assert!(validate_policy_definition(PolicyEnvironment::ProdAnalytics, &dup_tables).is_err());

        // Empty columns rejected.
        let mut empty_cols =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        empty_cols.tables[0].columns.clear();
        assert!(validate_policy_definition(PolicyEnvironment::ProdAnalytics, &empty_cols).is_err());

        // Empty column name rejected.
        let mut empty_col_name =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        empty_col_name.tables[0].columns[0].column = " ".to_owned();
        assert!(
            validate_policy_definition(PolicyEnvironment::ProdAnalytics, &empty_col_name).is_err()
        );

        // Duplicate columns rejected.
        let mut dup_cols = single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        let dup_col = dup_cols.tables[0].columns[0].clone();
        dup_cols.tables[0].columns.push(dup_col);
        assert!(validate_policy_definition(PolicyEnvironment::ProdAnalytics, &dup_cols).is_err());

        // Subsetting and table mode validation.
        {
            use crate::models::{
                LookupTableMode, PolicyCycleBreakEdge, PolicySubsettingConfig,
                PolicyVirtualForeignKey, TableMode,
            };
            let mut sub_def = PolicyDefinition {
                tables: vec![
                    PolicyTableRule {
                        schema_name: "dbo".to_owned(),
                        table_name: "customers".to_owned(),
                        mode: TableMode::DeIdentify,
                        incremental: None,
                        entity_type: None,
                        entity_key_column: None,
                        columns: vec![PolicyColumnRule {
                            column: "customer_id".to_owned(),
                            output_name: None,
                            classification: Some(ClassificationLabel::Public),
                            action: ColumnAction::Keep,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                            comment: None,
                            fk_override: false,
                            locked_for_children: false,
                        }],
                        rows: vec![],
                        where_filter: None,
                    },
                    PolicyTableRule {
                        schema_name: "dbo".to_owned(),
                        table_name: "audit_logs".to_owned(),
                        mode: TableMode::Truncate,
                        incremental: None,
                        entity_type: None,
                        entity_key_column: None,
                        columns: vec![PolicyColumnRule {
                            column: "log_id".to_owned(),
                            output_name: None,
                            classification: Some(ClassificationLabel::Public),
                            action: ColumnAction::Keep,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                            comment: None,
                            fk_override: false,
                            locked_for_children: false,
                        }],
                        rows: vec![],
                        where_filter: None,
                    },
                ],
                subsetting: Some(PolicySubsettingConfig {
                    targets: vec![crate::models::PolicySubsetTarget {
                        target_schema: "dbo".to_owned(),
                        target_table: "customers".to_owned(),
                        sample_percent: 10.0,
                        root_predicate: None,
                    }],
                    seed_ref: "staging-seed".to_owned(),
                    lookup_mode: LookupTableMode::Full,
                    out_of_subset_mode: crate::models::OutOfSubsetTableMode::Full,
                    cycle_break_edges: vec![],
                    virtual_foreign_keys: vec![],
                }),
                virtual_foreign_keys: Vec::new(),
            };
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_ok());

            for valid in [0.01, 0.25, 0.5, 33.33, 100.0] {
                sub_def.subsetting.as_mut().unwrap().targets[0].sample_percent = valid;
                assert!(
                    validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_ok(),
                    "expected {valid} to be valid"
                );
            }
            for invalid in [
                0.0,
                0.009,
                -1.0,
                100.1,
                f64::NAN,
                f64::INFINITY,
                f64::NEG_INFINITY,
            ] {
                sub_def.subsetting.as_mut().unwrap().targets[0].sample_percent = invalid;
                assert!(
                    validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err(),
                    "expected {invalid} to be rejected"
                );
            }
            sub_def.subsetting.as_mut().unwrap().targets[0].sample_percent = 10.0;

            sub_def.subsetting.as_mut().unwrap().seed_ref = "   ".to_owned();
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());
            sub_def.subsetting.as_mut().unwrap().seed_ref = "staging-seed".to_owned();

            sub_def.subsetting.as_mut().unwrap().targets[0].target_table = "audit_logs".to_owned();
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());

            // PreserveDestination is valid on non-root tables and rejected as a subsetting target.
            sub_def.tables[1].mode = TableMode::PreserveDestination;
            sub_def.subsetting.as_mut().unwrap().targets[0].target_table = "customers".to_owned();
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_ok());

            sub_def.subsetting.as_mut().unwrap().targets[0].target_table = "audit_logs".to_owned();
            let err = validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def)
                .expect_err("preserve_destination root must fail validation");
            assert!(err.to_string().contains("preserve_destination"));
            sub_def.tables[1].mode = TableMode::DeIdentify;

            sub_def.subsetting.as_mut().unwrap().targets[0].target_table = "missing".to_owned();
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());

            sub_def.subsetting.as_mut().unwrap().targets[0].target_table = "customers".to_owned();

            // Duplicate target table must be rejected.
            let dup = sub_def.subsetting.as_ref().unwrap().targets[0].clone();
            sub_def.subsetting.as_mut().unwrap().targets.push(dup);
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());
            sub_def.subsetting.as_mut().unwrap().targets.pop();

            // Empty targets must be rejected.
            let saved_target = sub_def.subsetting.as_mut().unwrap().targets.pop().unwrap();
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());
            sub_def
                .subsetting
                .as_mut()
                .unwrap()
                .targets
                .push(saved_target);

            // Legacy single-target JSON payload must deserialize and pass validation.
            let legacy_sub: PolicySubsettingConfig = serde_json::from_value(serde_json::json!({
                "target_schema": "dbo",
                "target_table": "customers",
                "sample_percent": 10,
                "root_predicate": "id > 0",
                "seed_ref": "staging-seed",
                "lookup_mode": "full"
            }))
            .expect("legacy payload deserializes");
            assert_eq!(legacy_sub.targets.len(), 1);
            assert_eq!(legacy_sub.targets[0].target_table, "customers");
            assert_eq!(
                legacy_sub.targets[0].root_predicate.as_deref(),
                Some("id > 0")
            );

            sub_def
                .subsetting
                .as_mut()
                .unwrap()
                .cycle_break_edges
                .push(PolicyCycleBreakEdge {
                    from_schema: "dbo".to_owned(),
                    from_table: "unlisted".to_owned(),
                    constraint_name: "fk_bad".to_owned(),
                });
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());

            // Virtual foreign key validation.
            sub_def
                .subsetting
                .as_mut()
                .unwrap()
                .cycle_break_edges
                .clear();
            let valid_vfk = PolicyVirtualForeignKey {
                name: "vfk_audit_customers".to_owned(),
                child_schema: "dbo".to_owned(),
                child_table: "audit_logs".to_owned(),
                child_columns: vec!["log_id".to_owned()],
                parent_schema: "dbo".to_owned(),
                parent_table: "customers".to_owned(),
                parent_columns: vec!["customer_id".to_owned()],
            };
            sub_def
                .subsetting
                .as_mut()
                .unwrap()
                .virtual_foreign_keys
                .push(valid_vfk.clone());
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_ok());

            // Duplicate edge name rejected.
            sub_def
                .subsetting
                .as_mut()
                .unwrap()
                .virtual_foreign_keys
                .push(valid_vfk.clone());
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());
            sub_def
                .subsetting
                .as_mut()
                .unwrap()
                .virtual_foreign_keys
                .pop();

            // Mismatched column lists rejected.
            sub_def.subsetting.as_mut().unwrap().virtual_foreign_keys[0]
                .child_columns
                .push("extra_col".to_owned());
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());
            sub_def.subsetting.as_mut().unwrap().virtual_foreign_keys[0]
                .child_columns
                .pop();

            // Empty column name rejected.
            sub_def.subsetting.as_mut().unwrap().virtual_foreign_keys[0].parent_columns =
                vec!["  ".to_owned()];
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());
            sub_def.subsetting.as_mut().unwrap().virtual_foreign_keys[0].parent_columns =
                vec!["customer_id".to_owned()];

            // Unselected table rejected.
            sub_def.subsetting.as_mut().unwrap().virtual_foreign_keys[0].parent_table =
                "unlisted".to_owned();
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());
            sub_def.subsetting.as_mut().unwrap().virtual_foreign_keys[0].parent_table =
                "customers".to_owned();

            // Empty name rejected.
            sub_def.subsetting.as_mut().unwrap().virtual_foreign_keys[0].name = " ".to_owned();
            assert!(validate_policy_definition(PolicyEnvironment::LowerEnv, &sub_def).is_err());
        }

        // validate_sql_ident error paths: empty, >128 chars, leading digit, disallowed symbol.
        assert!(validate_sql_ident("table", "").is_err());
        assert!(validate_sql_ident("table", &"a".repeat(129)).is_err());
        assert!(validate_sql_ident("table", "9patients").is_err());
        assert!(validate_sql_ident("table", "bad-name").is_err());
        validate_sql_ident("table", "_valid_9").expect("valid ident");

        // validate_object_store_url error paths: empty, SQL delimiters.
        assert!(validate_object_store_url("   ").is_err());
        assert!(validate_object_store_url("s3://bucket/wh--comment").is_err());
        assert!(validate_object_store_url("s3://bucket/wh/*comment*/").is_err());

        // Empty tables list renders friendly comment in DuckDB SQL.
        let empty_sql = render_duckdb_views_sql("lake-empty", "s3://synthetic-lake/warehouse", &[])
            .expect("empty views sql");
        assert!(
            empty_sql.contains("No published Iceberg tables registered yet for sink `lake-empty`")
        );
    }

    #[test]
    fn object_store_url_rejects_embedded_credentials_queries_and_fragments() {
        for allowed in [
            "s3://bucket/warehouse",
            "s3a://bucket/warehouse",
            "gs://bucket/warehouse",
            "gcs://bucket/warehouse",
            "az://container/warehouse",
            "file:///tmp/warehouse",
            "https://lake.example.invalid/warehouse",
            "http://lake.example.invalid:9000/warehouse",
            "abfss://container@account.dfs.core.windows.net/warehouse",
            "abfs://container@account.dfs.core.windows.net/warehouse",
            "abfss://container@account.dfs.core.windows.net:443/warehouse",
            "s3://bucket/users/alice@example.invalid/warehouse",
        ] {
            validate_object_store_url(allowed)
                .unwrap_or_else(|e| panic!("expected `{allowed}` to be allowed, got: {e}"));
        }

        for (rejected, secret_marker) in [
            ("https://user:canary_pass@host/wh", "canary_pass"),
            ("https://canary_user@host/wh", "canary_user"),
            ("s3://key:canary_s3_key@bucket/wh", "canary_s3_key"),
            ("s3a://key:canary_s3a_key@bucket/wh", "canary_s3a_key"),
            ("gs://key:canary_gs_key@bucket/wh", "canary_gs_key"),
            ("file://user:canary_file_pw@host/wh", "canary_file_pw"),
            ("https://host/wh?sig=canary_abc", "canary_abc"),
            ("https://host/wh#canary_frag", "canary_frag"),
            (
                "https://svc_user:canary_marker_123@lake.example.invalid/warehouse?sig=canary_sig_456",
                "canary_marker_123",
            ),
            (
                "abfss://container:canary_sas@account.dfs.core.windows.net/wh",
                "canary_sas",
            ),
            (
                "abfs://:canary_sas@account.dfs.core.windows.net/wh",
                "canary_sas",
            ),
            (
                "abfss://container@account.dfs.core.windows.net/wh?sv=canary_sig",
                "canary_sig",
            ),
            (
                "abfss://container@account.dfs.core.windows.net/wh#canary_frag",
                "canary_frag",
            ),
        ] {
            let err = validate_object_store_url(rejected)
                .expect_err(&format!("expected `{rejected}` to be rejected"));
            let msg = err.to_string();
            assert!(
                !msg.contains(secret_marker) && !msg.contains(rejected),
                "validation error must not echo URL or secret: {msg}"
            );
            assert!(
                msg.contains("secret_id"),
                "validation error should direct operators to secret_id: {msg}"
            );
        }
    }

    #[test]
    fn config_rejects_url_string_values_with_embedded_credentials() {
        // Safe URLs (including Azure ABFSS container@account and non-URL emails) remain allowed.
        reject_credential_keys_in_config(&json!({
            "endpoint": "https://lake.example.invalid/warehouse",
            "warehouse": "abfss://container@account.dfs.core.windows.net/warehouse",
            "path": "s3://bucket/users/alice@example.invalid/data",
            "owner": "ops@example.invalid"
        }))
        .expect("safe config URLs allowed");

        for (bad, expected_key, secret_marker) in [
            (
                json!({"endpoint": "https://svc_user:canary_pw_1@lake.example.invalid/wh"}),
                "endpoint",
                "canary_pw_1",
            ),
            (
                json!({"nested": {"dsn": "postgres://admin:canary_pw_2@db.example.invalid:5432/app"}}),
                "nested.dsn",
                "canary_pw_2",
            ),
            (
                json!({"mirrors": ["https://clean.example.invalid", "s3://key:canary_pw_3@bucket/wh"]}),
                "mirrors[1]",
                "canary_pw_3",
            ),
            (
                json!({"warehouse": "abfss://container:canary_pw_4@account.dfs.core.windows.net/wh"}),
                "warehouse",
                "canary_pw_4",
            ),
        ] {
            let err = reject_credential_keys_in_config(&bad)
                .expect_err("URL with embedded userinfo must be rejected");
            let msg = err.to_string();
            assert!(
                msg.contains(expected_key),
                "error should name key path `{expected_key}`: {msg}"
            );
            assert!(
                !msg.contains(secret_marker),
                "error must not leak secret value: {msg}"
            );
        }
    }

    #[test]
    fn sanitize_error_detail_scrubs_credentials_tokens_control_chars_and_bounds_length() {
        assert_eq!(
            sanitize_error_detail("sink write timeout after 30s on stage_9f4a21c8"),
            "sink write timeout after 30s on stage_9f4a21c8"
        );
        assert_eq!(
            sanitize_error_detail("  line1\r\n\tline2\x00\x1b[31m  "),
            "line1 line2[31m"
        );
        let uri_sanitized = sanitize_error_detail(
            "connect failed — postgres://svc_user:canary_p@ss@db.example.invalid:5432/app",
        );
        assert!(uri_sanitized.contains("postgres://<redacted>@db.example.invalid:5432/app"));
        assert!(!uri_sanitized.contains("svc_user"));
        assert!(!uri_sanitized.contains("canary_p@ss"));

        let auth_sanitized = sanitize_error_detail(
            "upstream 401 Authorization: Bearer synthetic_jwt_canary_123; Basic dXNlcjpwYXNz; tok=unbak_tok_deadbeef0123; pqc=unbak_pqt_payload.signature_xyz",
        );
        for canary in [
            "synthetic_jwt_canary_123",
            "dXNlcjpwYXNz",
            "unbak_tok_deadbeef0123",
            "unbak_pqt_payload.signature_xyz",
        ] {
            assert!(
                !auth_sanitized.contains(canary),
                "must redact `{canary}` in `{auth_sanitized}`"
            );
        }
        assert!(auth_sanitized.contains("Bearer <redacted>"));
        assert!(auth_sanitized.contains("Basic <redacted>"));

        let kv_sanitized = sanitize_error_detail(
            r#"config error password=canary_pw_a api-key: "canary_key_b" sas_token=canary_sas_c connection_string="Server=db.example.invalid;Password=canary_pw_d""#,
        );
        for canary in ["canary_pw_a", "canary_key_b", "canary_sas_c", "canary_pw_d"] {
            assert!(
                !kv_sanitized.contains(canary),
                "must redact `{canary}` in `{kv_sanitized}`"
            );
        }
        assert!(kv_sanitized.contains("password=<redacted>"));
        assert!(kv_sanitized.contains(r#"api-key: "<redacted>""#));
        assert!(kv_sanitized.contains("sas_token=<redacted>"));
        assert!(kv_sanitized.contains(r#"connection_string="<redacted>""#));

        let sas_url_sanitized = sanitize_error_detail(
            "Azure Blob LIST request failed: error sending request for url (https://acct.blob.core.windows.net/c?restype=container&comp=list&sv=2024-01-01&sig=SUPERSECRETSASTOKENVALUE)",
        );
        assert!(
            sas_url_sanitized.contains("https://acct.blob.core.windows.net/c?<redacted>)"),
            "expected URI query to be redacted: {sas_url_sanitized}"
        );
        assert!(!sas_url_sanitized.contains("SUPERSECRETSASTOKENVALUE"));
        assert!(!sas_url_sanitized.contains("sv=2024-01-01"));

        let sig_kv_sanitized = sanitize_error_detail(
            "query rejected sig=canary_sig_value&x-amz-signature=canary_amz_sig",
        );
        assert!(!sig_kv_sanitized.contains("canary_sig_value"));
        assert!(!sig_kv_sanitized.contains("canary_amz_sig"));
        assert!(sig_kv_sanitized.contains("sig=<redacted>"));
        assert!(sig_kv_sanitized.contains("x-amz-signature=<redacted>"));

        let oversized = "é".repeat(MAX_ERROR_DETAIL_CHARS + 50);
        let bounded = sanitize_error_detail(&oversized);
        assert_eq!(bounded.chars().count(), MAX_ERROR_DETAIL_CHARS);
        assert!(bounded.ends_with('…'));
    }

    #[test]
    fn validate_connection_config_confines_mssql_bak_paths_and_rejects_traversal() {
        let prefix = Path::new("/var/lib/unbak/backups");

        // Relative paths and remote object-store URIs are accepted even without a server prefix.
        for ok_cfg in [
            json!({}),
            json!({"bucket": "synthetic-baks"}),
            json!({"uri": "nightly/clinic.bak"}),
            json!({"path": "clinic.bak"}),
            json!({"uri": "file://nightly/clinic.bak"}),
            json!({"uri": "s3://synthetic-bucket/nightly/clinic.bak"}),
        ] {
            validate_connection_config("mssql-bak", &ok_cfg, None)
                .unwrap_or_else(|e| panic!("expected {ok_cfg} to pass without prefix: {e}"));
        }

        // Absolute paths inside configured backup prefix (including redundant slashes and localhost) pass.
        for ok_abs in [
            json!({"uri": "file:///var/lib/unbak/backups/clinic.bak"}),
            json!({"uri": "file:////var/lib/unbak/backups//sub/clinic.bak"}),
            json!({"uri": "file://localhost/var/lib/unbak/backups/clinic.bak"}),
            json!({"path": "/var/lib/unbak/backups/clinic.bak"}),
            json!({"uri": "file:///var/lib/unbak/backups/my%20clinic.bak"}),
        ] {
            validate_connection_config("mssql-bak", &ok_abs, Some(prefix))
                .unwrap_or_else(|e| panic!("expected {ok_abs} to pass with prefix: {e}"));
        }

        // Absolute paths without a configured prefix are rejected.
        assert!(
            validate_connection_config(
                "mssql-bak",
                &json!({"uri": "file:///var/lib/unbak/backups/clinic.bak"}),
                None,
            )
            .is_err()
        );
        assert!(
            validate_connection_config("mssql-bak", &json!({"path": "/etc/passwd"}), None,)
                .is_err()
        );

        // Traversal, percent-encoded traversal, NUL bytes, unexpected schemes, and outside-prefix paths are rejected.
        for bad_cfg in [
            json!({"uri": "../outside/canary.txt"}),
            json!({"path": "sub/../../outside/canary.txt"}),
            json!({"uri": "/var/lib/unbak/backups/../outside/canary.txt"}),
            json!({"uri": "file:///var/lib/unbak/backups/%2e%2e/outside/canary.txt"}),
            json!({"uri": "file:///var/lib/unbak/backups/%2E%2E/outside/canary.txt"}),
            json!({"uri": "file:///var/lib/unbak/backups_evil/canary.bak"}),
            json!({"uri": "file:///var/lib/unbak/backups"}),
            json!({"uri": "file:///outside/missing.bak"}),
            json!({"uri": "file:///var/lib/unbak/backups/a%00b.bak"}),
            json!({"path": "a\0b.bak"}),
            json!({"uri": "http://169.254.169.254/latest/meta-data"}),
            json!({"uri": "ftp://example.invalid/a.bak"}),
            json!({"uri": "file:/etc/passwd"}),
            json!({"path": "file:///var/lib/unbak/backups/a.bak"}),
            json!({"uri": "file:///var/lib/unbak/backups/a%2.bak"}),
            json!({"uri": "a\\..\\b.bak"}),
            json!({"uri": ""}),
            json!({"uri": 123}),
        ] {
            assert!(
                validate_connection_config("mssql-bak", &bad_cfg, Some(prefix)).is_err(),
                "expected {bad_cfg} to be rejected"
            );
        }

        // Multi-byte UTF-8 paths and URIs must never panic on byte-index prefix checks.
        for ok_utf8 in [
            json!({"uri": "🔥🔥"}),
            json!({"uri": "file://🔥🔥🔥/a.bak"}),
            json!({"uri": "FILE://LOCALHOST/var/lib/unbak/backups/clinic.bak"}),
        ] {
            validate_connection_config("mssql-bak", &ok_utf8, Some(prefix)).unwrap_or_else(|e| {
                panic!("expected UTF-8/case-insensitive {ok_utf8} to pass: {e}")
            });
        }
        assert!(
            validate_connection_config(
                " mssql-bak ",
                &json!({"uri": "file://🔥🔥🔥/../escape.bak"}),
                Some(prefix),
            )
            .is_err()
        );
        assert!(
            validate_connection_config(
                "mssql-bak",
                &json!({"uri": "FILE:/etc/passwd"}),
                Some(prefix)
            )
            .is_err()
        );

        // Non-mssql-bak kinds are unaffected.
        assert!(
            validate_connection_config(
                "postgres",
                &json!({"uri": "postgres://db.example.invalid/app"}),
                None
            )
            .is_ok()
        );
    }

    #[test]
    fn validate_mssql_bak_remote_uri_rejects_query_fragment_and_invalid_buckets() {
        for ok_uri in [
            "s3://backups.example.com/nightly/clinic.bak",
            "s3://backups.example.com",
            "s3a://synthetic-bucket/prefix/file.bak",
            "gs://bucket_1/prefix/file.bak",
            "gcs://synthetic-bucket/file.bak",
            "abfs://container@prodacct01.dfs.core.windows.net/file.bak",
            "abfss://container@prodacct01.dfs.core.windows.net/file.bak",
            "abfss://container@prodacct01.blob.core.windows.net/file.bak",
            "abfss://container@prodacct01.dfs.core.windows.net:443/file.bak",
        ] {
            validate_connection_config("mssql-bak", &json!({"uri": ok_uri}), None)
                .unwrap_or_else(|e| panic!("expected `{ok_uri}` to pass: {e}"));
            assert!(
                normalize_uri_target(ok_uri).is_some(),
                "expected normalize_uri_target(`{ok_uri}`) to return Some"
            );
        }

        for ok_short_azure in [
            "az://prod-container/prefix/file.bak",
            "abfs://prod-container/prefix/file.bak",
            "abfss://prod-container/prefix/file.bak",
        ] {
            validate_connection_config(
                "mssql-bak",
                &json!({"uri": ok_short_azure, "account_name": "prodacct01"}),
                None,
            )
            .unwrap_or_else(|e| {
                panic!("expected `{ok_short_azure}` with account_name to pass: {e}")
            });
            assert!(
                normalize_uri_target(ok_short_azure).is_some(),
                "expected normalize_uri_target(`{ok_short_azure}`) to return Some"
            );
        }

        for bad_uri in [
            "s3://backups.example.com?probe",
            "s3://backups.example.com#frag",
            "s3://backups.example.com/file.bak?probe=1",
            "s3://backups.example.com/file.bak#frag",
            "az://prod-container?restype=service",
            "az://prod-container?restype=service&comp=properties&",
            "gs://bucket?alt=media",
            "gcs://bucket#frag",
            "s3://127.0.0.1:8080?probe",
            "s3://127.0.0.1:8080/file.bak",
            "s3://user@backups.example.com/file.bak",
            "s3://backups.example.com%3Fprobe/file.bak",
            "s3://backups.example.com%23frag/file.bak",
            "s3://backups.example.com%3fprobe",
            "s3://backups.example.com%23frag",
            "s3://bucket with space/file.bak",
            "s3://bucket/file with space.bak",
            "s3:///missing-bucket.bak",
            "s3://.leading-dot/file.bak",
            "s3://trailing-dot./file.bak",
            "s3://-leading-dash/file.bak",
            "s3://trailing-dash-/file.bak",
            "s3://double..dot/file.bak",
            "s3://bucket\\evil/file.bak",
            "az://container@prodacct01.blob.core.windows.net/file.bak",
            "abfs://container:pw@prodacct01.dfs.core.windows.net/file.bak",
            "abfss://@prodacct01.dfs.core.windows.net/file.bak",
            "abfss://a@b@prodacct01.dfs.core.windows.net/file.bak",
            "abfss://container@evil.example.com/file.bak",
            "abfss://container@ab.dfs.core.windows.net/file.bak",
        ] {
            let err = validate_connection_config("mssql-bak", &json!({"uri": bad_uri}), None)
                .expect_err(&format!("expected `{bad_uri}` to be rejected"));
            let msg = err.to_string();
            assert!(
                !msg.contains(bad_uri),
                "validation error must not echo raw URI: {msg}"
            );
            assert!(
                validate_connection_config("mssql-bak", &json!({"backup_uri": bad_uri}), None)
                    .is_err(),
                "expected backup_uri `{bad_uri}` to be rejected"
            );
            assert_eq!(
                normalize_uri_target(bad_uri),
                None,
                "expected normalize_uri_target(`{bad_uri}`) to fail closed (None)"
            );
            assert_eq!(
                extract_secret_target_binding(
                    ProbeJobTargetKind::Connection,
                    "mssql-bak",
                    None,
                    &json!({"uri": bad_uri}),
                ),
                None,
                "expected extract_secret_target_binding(`{bad_uri}`) to fail closed (None)"
            );
        }
    }

    #[test]
    fn azure_uri_authority_and_account_binding_enforces_fail_closed_contract() {
        // 1. Standard @-authority URIs bind secrets to the resolved account name without needing
        //    a separate `account_name` field, matching the canonical form of short URIs.
        let abfss_binding = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "mssql-bak",
            None,
            &json!({"uri": "abfss://backups@prodacct01.dfs.core.windows.net/sql/"}),
        )
        .expect("abfss @-authority should bind");
        assert_eq!(
            abfss_binding.primary_target,
            "abfss://backups|account=prodacct01"
        );

        let blob_binding = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "iceberg",
            Some("abfss://warehouse@prodacct01.blob.core.windows.net/iceberg/"),
            &json!({"namespace": "clinical"}),
        )
        .expect("abfss blob @-authority sink should bind");
        assert_eq!(
            blob_binding.primary_target,
            "abfss://warehouse|account=prodacct01"
        );

        // 2. Omitted `account_name` without custom `endpoint_url` fails closed (never falls back
        //    to `"storageaccount"`).
        assert_eq!(
            extract_secret_target_binding(
                ProbeJobTargetKind::Connection,
                "mssql-bak",
                None,
                &json!({"uri": "az://backups/sql/"}),
            ),
            None
        );
        assert_eq!(
            extract_secret_target_binding(
                ProbeJobTargetKind::Sink,
                "iceberg",
                Some("az://warehouse/iceberg/"),
                &json!({"namespace": "clinical"}),
            ),
            None
        );
        assert!(
            validate_connection_config("mssql-bak", &json!({"uri": "az://backups/sql/"}), None)
                .is_err()
        );

        // 3. Omitted `account_name` WITH custom `endpoint_url` (e.g. Azurite) succeeds.
        let azurite_binding = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "mssql-bak",
            None,
            &json!({
                "uri": "az://backups/sql/",
                "endpoint_url": "http://127.0.0.1:10000/devstoreaccount1"
            }),
        )
        .expect("custom endpoint should allow omitted account_name");
        assert_eq!(azurite_binding.primary_target, "az://backups");
        assert!(
            validate_connection_config(
                "mssql-bak",
                &json!({
                    "uri": "az://backups/sql/",
                    "endpoint_url": "http://127.0.0.1:10000/devstoreaccount1"
                }),
                None,
            )
            .is_ok()
        );

        // 4. Conflicting @-authority account and explicit `account_name` fail closed.
        assert_eq!(
            extract_secret_target_binding(
                ProbeJobTargetKind::Connection,
                "mssql-bak",
                None,
                &json!({
                    "uri": "abfss://backups@prodacct01.dfs.core.windows.net/sql/",
                    "account_name": "otheracct02"
                }),
            ),
            None
        );
        assert!(
            validate_connection_config(
                "mssql-bak",
                &json!({
                    "uri": "abfss://backups@prodacct01.dfs.core.windows.net/sql/",
                    "account_name": "otheracct02"
                }),
                None,
            )
            .is_err()
        );
    }

    fn test_column(
        ordinal: u32,
        name: &str,
        native_type: &str,
        logical_type: &str,
        nullable: bool,
        is_primary_key: bool,
        classification_label: Option<&str>,
    ) -> CatalogColumnDto {
        CatalogColumnDto {
            id: Uuid::new_v4(),
            ordinal,
            name: name.to_owned(),
            native_type: native_type.to_owned(),
            logical_type: logical_type.to_owned(),
            nullable,
            is_primary_key,
            unsupported_reason: None,
            classification_label: classification_label.map(str::to_owned),
            description: None,
        }
    }

    fn test_table(
        schema_name: &str,
        table_name: &str,
        primary_key: &[&str],
        columns: Vec<CatalogColumnDto>,
    ) -> CatalogTableDto {
        CatalogTableDto {
            id: Uuid::new_v4(),
            schema_name: schema_name.to_owned(),
            table_name: table_name.to_owned(),
            primary_key: primary_key.iter().map(|s| (*s).to_owned()).collect(),
            estimated_rows: None,
            estimated_bytes: None,
            description: None,
            columns,
            foreign_keys: Vec::new(),
        }
    }

    fn test_active_policy(
        policy_id: Uuid,
        name: &str,
        version: u32,
        tables: Vec<(&str, &str, Vec<&str>)>,
    ) -> (Policy, PolicyVersion) {
        let now = Timestamp::UNIX_EPOCH;
        let policy = Policy {
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            id: policy_id,
            name: name.to_owned(),
            description: String::new(),
            connection_id: Uuid::from_u128(1),
            sink_id: Uuid::from_u128(2),
            environment: PolicyEnvironment::ProdAnalytics,
            target_mode: crate::models::TargetMode::Lake,
            created_by: Uuid::from_u128(3),
            created_at: now,
            latest_version: version,
            latest_version_state: Some(PolicyVersionState::Approved),
            latest_approved_version: Some(version),
            archived_at: None,
            archived_by: None,
            parent_policy_id: None,
            inherited_parent_version: None,
            parent_policy_name: None,
            parent_latest_approved_version: None,
            parent_update_available: None,
        };
        let definition = PolicyDefinition {
            subsetting: None,
            tables: tables
                .into_iter()
                .map(|(schema_name, table_name, cols)| PolicyTableRule {
                    schema_name: schema_name.to_owned(),
                    table_name: table_name.to_owned(),
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: cols
                        .into_iter()
                        .map(|column| PolicyColumnRule {
                            column: column.to_owned(),
                            output_name: None,
                            classification: Some(ClassificationLabel::Public),
                            action: ColumnAction::Keep,
                            entity_type: None,
                            key_name: None,
                            transform_params: None,
                            preset_id: None,
                            comment: None,
                            fk_override: false,
                            locked_for_children: false,
                        })
                        .collect(),
                    rows: Vec::new(),
                    where_filter: None,
                })
                .collect(),
            virtual_foreign_keys: Vec::new(),
        };
        let policy_version = PolicyVersion {
            id: Uuid::new_v4(),
            policy_id,
            version,
            state: PolicyVersionState::Approved,
            author_id: Uuid::from_u128(3),
            author_display_name: None,
            author_username: None,
            definition,
            definition_hash: "0".repeat(64),
            created_at: now,
            submitted_at: Some(now),
            finalized_at: Some(now),
            inherited_parent_version: None,
            override_patch: None,
        };
        (policy, policy_version)
    }

    #[test]
    fn compute_schema_drift_covers_all_eight_branches_and_fields() {
        let connection_id = Uuid::from_u128(0x10);
        let prev_snapshot_id = Uuid::from_u128(0x20);
        let snapshot_id = Uuid::from_u128(0x30);
        let detected_at = Timestamp::from_second(1_700_000_000).expect("valid timestamp");

        let policy_id = Uuid::from_u128(0x40);
        let (policy, policy_version) = test_active_policy(
            policy_id,
            "analytics-core",
            3,
            vec![
                ("dbo", "dropped_tbl", vec!["id"]),
                (
                    "dbo",
                    "events",
                    vec!["old_col", "multi_col", "tight_allowed"],
                ),
                ("dbo", "pk_order", vec!["a", "b"]),
            ],
        );
        let expected_policy_ref = AffectedPolicyRef {
            policy_id,
            policy_name: "analytics-core".to_owned(),
            policy_version: 3,
        };
        let active_policies = [ActivePolicyContext {
            policy: &policy,
            version: &policy_version,
        }];

        let previous_tables = vec![
            // Branch 1: TableRemoved (1 column -> singular "column")
            test_table(
                "dbo",
                "dropped_tbl",
                &["id"],
                vec![test_column(0, "id", "INT", "int32", false, true, None)],
            ),
            // Branch 3 (3a, 3b, 3c): matching table with removed, added, and modified columns
            test_table(
                "dbo",
                "events",
                &["id"],
                vec![
                    test_column(0, "id", "INT", "int32", false, true, None),
                    test_column(1, "old_col", "VARCHAR(32)", "string", true, false, None),
                    // Triggers TypeChanged + NullabilityChanged + PrimaryKeyChanged on same column
                    test_column(2, "multi_col", "INT", "int32", true, false, None),
                    // Tightening NULL -> NOT NULL on allow-listed column (Breaking)
                    test_column(3, "tight_allowed", "INT", "int32", true, false, None),
                    // Tightening NULL -> NOT NULL on unreferenced column (NonBreaking)
                    test_column(4, "tight_unlisted", "INT", "int32", true, false, None),
                    // Logical-only type change + loosening NOT NULL -> NULL (NonBreaking)
                    test_column(
                        5,
                        "logical_and_loosen",
                        "TEXT",
                        "string",
                        false,
                        false,
                        None,
                    ),
                ],
            ),
            // Branch 3d: table-level PK order change without column-level is_primary_key change
            test_table(
                "dbo",
                "pk_order",
                &["a", "b"],
                vec![
                    test_column(0, "a", "INT", "int32", false, true, None),
                    test_column(1, "b", "INT", "int32", false, true, None),
                ],
            ),
        ];

        let new_tables = vec![
            // Branch 2: TableAdded (2 columns -> plural "columns")
            test_table(
                "dbo",
                "added_tbl",
                &["id"],
                vec![
                    test_column(0, "id", "INT", "int32", false, true, None),
                    test_column(1, "label", "TEXT", "string", true, false, None),
                ],
            ),
            // Matching table `events` (also changes table.primary_key, which MUST be suppressed by
            // `emitted_column_pk_change` because `multi_col` already emitted a column PK change).
            test_table(
                "dbo",
                "events",
                &["id", "multi_col"],
                vec![
                    test_column(0, "id", "INT", "int32", false, true, None),
                    test_column(
                        1,
                        "new_classified",
                        "NVARCHAR(64)",
                        "string",
                        true,
                        false,
                        Some("phi_direct"),
                    ),
                    test_column(2, "new_unclassified", "INT", "int32", false, false, None),
                    test_column(3, "multi_col", "BIGINT", "int64", false, true, None),
                    test_column(4, "tight_allowed", "INT", "int32", false, false, None),
                    test_column(5, "tight_unlisted", "INT", "int32", false, false, None),
                    test_column(6, "logical_and_loosen", "TEXT", "json", true, false, None),
                ],
            ),
            // Branch 3d: table-level primary key list changed from (a, b) -> (b, a)
            test_table(
                "dbo",
                "pk_order",
                &["b", "a"],
                vec![
                    test_column(0, "a", "INT", "int32", false, true, None),
                    test_column(1, "b", "INT", "int32", false, true, None),
                ],
            ),
        ];

        let changes = compute_schema_drift(
            connection_id,
            prev_snapshot_id,
            snapshot_id,
            &previous_tables,
            &new_tables,
            &active_policies,
            detected_at,
        );

        // Check deterministic output order:
        // 1. TableRemoved (dbo.dropped_tbl)
        // 2. TableAdded (dbo.added_tbl)
        // 3. Matching tables in BTreeMap order: dbo.events, then dbo.pk_order
        //    Within dbo.events:
        //      3a. ColumnRemoved: old_col
        //      3b. ColumnAdded: new_classified, new_unclassified
        //      3c. Modified columns in BTreeMap order:
        //          - logical_and_loosen: TypeChanged, NullabilityChanged
        //          - multi_col: TypeChanged, NullabilityChanged, PrimaryKeyChanged
        //          - tight_allowed: NullabilityChanged
        //          - tight_unlisted: NullabilityChanged
        //      (3d suppressed for dbo.events by emitted_column_pk_change)
        //    Within dbo.pk_order:
        //      3d. PrimaryKeyChanged (table-level)
        let summary: Vec<(&str, Option<&str>, SchemaChangeKind, SchemaChangeSeverity)> = changes
            .iter()
            .map(|c| {
                (
                    c.table_name.as_str(),
                    c.column_name.as_deref(),
                    c.change_kind,
                    c.severity,
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (
                    "dropped_tbl",
                    None,
                    SchemaChangeKind::TableRemoved,
                    SchemaChangeSeverity::Breaking,
                ),
                (
                    "added_tbl",
                    None,
                    SchemaChangeKind::TableAdded,
                    SchemaChangeSeverity::NonBreaking,
                ),
                (
                    "events",
                    Some("old_col"),
                    SchemaChangeKind::ColumnRemoved,
                    SchemaChangeSeverity::Breaking,
                ),
                (
                    "events",
                    Some("new_classified"),
                    SchemaChangeKind::ColumnAdded,
                    SchemaChangeSeverity::NonBreaking,
                ),
                (
                    "events",
                    Some("new_unclassified"),
                    SchemaChangeKind::ColumnAdded,
                    SchemaChangeSeverity::NonBreaking,
                ),
                (
                    "events",
                    Some("logical_and_loosen"),
                    SchemaChangeKind::TypeChanged,
                    SchemaChangeSeverity::Breaking,
                ),
                (
                    "events",
                    Some("logical_and_loosen"),
                    SchemaChangeKind::NullabilityChanged,
                    SchemaChangeSeverity::NonBreaking,
                ),
                (
                    "events",
                    Some("multi_col"),
                    SchemaChangeKind::TypeChanged,
                    SchemaChangeSeverity::Breaking,
                ),
                (
                    "events",
                    Some("multi_col"),
                    SchemaChangeKind::NullabilityChanged,
                    SchemaChangeSeverity::Breaking,
                ),
                (
                    "events",
                    Some("multi_col"),
                    SchemaChangeKind::PrimaryKeyChanged,
                    SchemaChangeSeverity::Breaking,
                ),
                (
                    "events",
                    Some("tight_allowed"),
                    SchemaChangeKind::NullabilityChanged,
                    SchemaChangeSeverity::Breaking,
                ),
                (
                    "events",
                    Some("tight_unlisted"),
                    SchemaChangeKind::NullabilityChanged,
                    SchemaChangeSeverity::NonBreaking,
                ),
                (
                    "pk_order",
                    None,
                    SchemaChangeKind::PrimaryKeyChanged,
                    SchemaChangeSeverity::Breaking,
                ),
            ]
        );

        // Verify all 11 invariant fields across every emitted change and distinct UUIDs.
        let unique_ids: BTreeSet<Uuid> = changes.iter().map(|c| c.id).collect();
        assert_eq!(unique_ids.len(), changes.len());
        for change in &changes {
            assert_eq!(change.connection_id, connection_id);
            assert_eq!(change.previous_snapshot_id, prev_snapshot_id);
            assert_eq!(change.snapshot_id, snapshot_id);
            assert_eq!(change.schema_name, "dbo");
            assert_eq!(change.status, SchemaChangeStatus::Unresolved);
            assert_eq!(change.detected_at, detected_at);
            assert_eq!(change.resolved_by, None);
            assert_eq!(change.resolved_at, None);
            assert_eq!(change.resolution_note, None);
        }

        // Branch 1: TableRemoved
        let c = &changes[0];
        assert_eq!(c.previous_native_type, None);
        assert_eq!(c.new_native_type, None);
        assert_eq!(c.previous_logical_type, None);
        assert_eq!(c.new_logical_type, None);
        assert_eq!(c.previous_nullable, None);
        assert_eq!(c.new_nullable, None);
        assert_eq!(c.previous_is_primary_key, None);
        assert_eq!(c.new_is_primary_key, None);
        assert_eq!(c.details, "Table dropped from source (had 1 column)");
        assert_eq!(c.affected_policy_ids, vec![policy_id]);
        assert_eq!(c.affected_policies, vec![expected_policy_ref.clone()]);

        // Branch 2: TableAdded
        let c = &changes[1];
        assert_eq!(c.previous_native_type, None);
        assert_eq!(c.new_native_type, None);
        assert_eq!(c.previous_logical_type, None);
        assert_eq!(c.new_logical_type, None);
        assert_eq!(c.previous_nullable, None);
        assert_eq!(c.new_nullable, None);
        assert_eq!(c.previous_is_primary_key, None);
        assert_eq!(c.new_is_primary_key, None);
        assert_eq!(c.details, "New table discovered (2 columns)");
        assert!(c.affected_policy_ids.is_empty());
        assert!(c.affected_policies.is_empty());

        // Branch 3a: ColumnRemoved
        let c = &changes[2];
        assert_eq!(c.previous_native_type.as_deref(), Some("VARCHAR(32)"));
        assert_eq!(c.new_native_type, None);
        assert_eq!(c.previous_logical_type.as_deref(), Some("string"));
        assert_eq!(c.new_logical_type, None);
        assert_eq!(c.previous_nullable, Some(true));
        assert_eq!(c.new_nullable, None);
        assert_eq!(c.previous_is_primary_key, Some(false));
        assert_eq!(c.new_is_primary_key, None);
        assert_eq!(c.details, "Dropped from source (was VARCHAR(32))");
        assert_eq!(c.affected_policy_ids, vec![policy_id]);
        assert_eq!(c.affected_policies, vec![expected_policy_ref.clone()]);

        // Branch 3b: ColumnAdded (classified & unclassified)
        let c = &changes[3];
        assert_eq!(c.previous_native_type, None);
        assert_eq!(c.new_native_type.as_deref(), Some("NVARCHAR(64)"));
        assert_eq!(c.previous_logical_type, None);
        assert_eq!(c.new_logical_type.as_deref(), Some("string"));
        assert_eq!(c.previous_nullable, None);
        assert_eq!(c.new_nullable, Some(true));
        assert_eq!(c.previous_is_primary_key, None);
        assert_eq!(c.new_is_primary_key, Some(false));
        assert_eq!(c.details, "NVARCHAR(64), NULL · phi_direct");
        assert!(c.affected_policy_ids.is_empty());
        assert!(c.affected_policies.is_empty());

        assert_eq!(changes[4].details, "INT, NOT NULL · unclassified");

        // Branch 3c: logical-only TypeChanged + loosening NullabilityChanged
        assert_eq!(changes[5].details, "string -> json (logical), NULL");
        assert_eq!(changes[6].details, "NOT NULL -> NULL (TEXT)");

        // Branch 3c: multi_col (TypeChanged, NullabilityChanged, PrimaryKeyChanged)
        for c in &changes[7..=9] {
            assert_eq!(c.previous_native_type.as_deref(), Some("INT"));
            assert_eq!(c.new_native_type.as_deref(), Some("BIGINT"));
            assert_eq!(c.previous_logical_type.as_deref(), Some("int32"));
            assert_eq!(c.new_logical_type.as_deref(), Some("int64"));
            assert_eq!(c.previous_nullable, Some(true));
            assert_eq!(c.new_nullable, Some(false));
            assert_eq!(c.previous_is_primary_key, Some(false));
            assert_eq!(c.new_is_primary_key, Some(true));
            assert_eq!(c.affected_policy_ids, vec![policy_id]);
            assert_eq!(c.affected_policies, vec![expected_policy_ref.clone()]);
        }
        assert_eq!(changes[7].details, "INT -> BIGINT, NOT NULL");
        assert_eq!(changes[8].details, "NULL -> NOT NULL (BIGINT)");
        assert_eq!(changes[9].details, "Added to primary key");

        // Branch 3d: table-level PrimaryKeyChanged
        let c = &changes[12];
        assert_eq!(c.previous_native_type, None);
        assert_eq!(c.new_native_type, None);
        assert_eq!(c.previous_logical_type, None);
        assert_eq!(c.new_logical_type, None);
        assert_eq!(c.previous_nullable, None);
        assert_eq!(c.new_nullable, None);
        assert_eq!(c.previous_is_primary_key, None);
        assert_eq!(c.new_is_primary_key, None);
        assert_eq!(c.details, "Primary key changed: (a, b) -> (b, a)");
        assert_eq!(c.affected_policy_ids, vec![policy_id]);
        assert_eq!(c.affected_policies, vec![expected_policy_ref]);
    }

    #[test]
    fn compute_schema_drift_pk_removed_and_table_pk_from_none() {
        let connection_id = Uuid::from_u128(0x11);
        let prev_snapshot_id = Uuid::from_u128(0x21);
        let snapshot_id = Uuid::from_u128(0x31);
        let detected_at = Timestamp::UNIX_EPOCH;

        let previous_tables = vec![
            test_table(
                "dbo",
                "col_pk_drop",
                &["id"],
                vec![test_column(0, "id", "INT", "int32", false, true, None)],
            ),
            test_table(
                "dbo",
                "tbl_pk_add",
                &[],
                vec![test_column(0, "id", "INT", "int32", false, false, None)],
            ),
        ];
        let new_tables = vec![
            test_table(
                "dbo",
                "col_pk_drop",
                &[],
                vec![test_column(0, "id", "INT", "int32", false, false, None)],
            ),
            test_table(
                "dbo",
                "tbl_pk_add",
                &["id"],
                vec![test_column(0, "id", "INT", "int32", false, false, None)],
            ),
        ];

        let changes = compute_schema_drift(
            connection_id,
            prev_snapshot_id,
            snapshot_id,
            &previous_tables,
            &new_tables,
            &[],
            detected_at,
        );

        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].table_name, "col_pk_drop");
        assert_eq!(changes[0].column_name.as_deref(), Some("id"));
        assert_eq!(changes[0].details, "Removed from primary key");

        assert_eq!(changes[1].table_name, "tbl_pk_add");
        assert_eq!(changes[1].column_name, None);
        assert_eq!(changes[1].details, "Primary key changed: (none) -> (id)");
    }

    #[test]
    fn extract_secret_target_binding_includes_http_scheme_and_port() {
        let ch_https = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"url": "https://db.example.com:8443", "database": "default"}),
        )
        .expect("https clickhouse binding");
        assert_eq!(ch_https.primary_target, "https://db.example.com:8443");

        // Downgrading scheme or changing port produces a distinct binding.
        let ch_http_same_port = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"url": "http://db.example.com:8443", "database": "default"}),
        )
        .expect("http clickhouse binding");
        assert_ne!(ch_https, ch_http_same_port);

        let ch_https_diff_port = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"url": "https://db.example.com:9999", "database": "default"}),
        )
        .expect("redirected clickhouse binding");
        assert_ne!(ch_https, ch_https_diff_port);

        // Equivalent default-port representations canonicalize to the exact same binding.
        let https_implicit = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"url": "HTTPS://DB.EXAMPLE.COM./"}),
        )
        .expect("implicit 443");
        let https_explicit = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"endpoint": "https://db.example.com:443"}),
        )
        .expect("explicit 443");
        assert_eq!(https_implicit, https_explicit);
        assert_eq!(https_implicit.primary_target, "https://db.example.com:443");

        let http_implicit = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"url": "http://db.example.com"}),
        )
        .expect("implicit 80");
        let http_explicit = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"url": "http://db.example.com:80"}),
        )
        .expect("explicit 80");
        assert_eq!(http_implicit, http_explicit);
        assert_eq!(http_implicit.primary_target, "http://db.example.com:80");
        assert_ne!(https_implicit, http_implicit);

        // Alias keys disagreeing on scheme or port fail closed.
        assert!(
            extract_secret_target_binding(
                ProbeJobTargetKind::Sink,
                "clickhouse",
                None,
                &json!({
                    "url": "https://db.example.com:8443",
                    "endpoint": "http://db.example.com:8443"
                }),
            )
            .is_none()
        );
        assert!(
            extract_secret_target_binding(
                ProbeJobTargetKind::Sink,
                "clickhouse",
                None,
                &json!({
                    "url": "https://db.example.com:8443",
                    "endpoint": "https://db.example.com:9443"
                }),
            )
            .is_none()
        );

        // Iceberg catalog_url / catalog_uri and endpoint / endpoint_url include scheme & port.
        let ice_tls = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "iceberg",
            Some("s3://warehouse/lake"),
            &json!({
                "catalog_url": "https://catalog.example.com",
                "endpoint": "https://s3.example.com:9000"
            }),
        )
        .expect("iceberg tls");
        assert_eq!(
            ice_tls.secondary_target.as_deref(),
            Some("https://catalog.example.com:443")
        );
        assert_eq!(
            ice_tls.storage_endpoint.as_deref(),
            Some("https://s3.example.com:9000")
        );
        let ice_downgraded = extract_secret_target_binding(
            ProbeJobTargetKind::Sink,
            "iceberg",
            Some("s3://warehouse/lake"),
            &json!({
                "catalog_uri": "http://catalog.example.com:443",
                "endpoint_url": "https://s3.example.com:9000"
            }),
        )
        .expect("iceberg downgraded");
        assert_ne!(ice_tls, ice_downgraded);

        // mssql-bak custom endpoints include scheme & port.
        let bak_https = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "mssql-bak",
            None,
            &json!({
                "uri": "s3://backups/prod.bak",
                "endpoint": "https://minio.example.com:9000"
            }),
        )
        .expect("mssql-bak https");
        let bak_http = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "mssql-bak",
            None,
            &json!({
                "uri": "s3://backups/prod.bak",
                "endpoint_url": "http://minio.example.com:9000"
            }),
        )
        .expect("mssql-bak http");
        assert_ne!(bak_https, bak_http);
    }

    #[test]
    fn extract_secret_target_binding_and_target_endpoint_changed_cover_postgres_port_and_sslmode() {
        // Omitted port/sslmode match explicit defaults (5432 / prefer).
        let pg_default = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &json!({"host": "db.example.com", "database": "app"}),
        )
        .expect("default pg binding");
        let pg_explicit = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &json!({"host": "DB.EXAMPLE.COM", "port": "5432", "sslmode": "PREFER", "database": "app"}),
        )
        .expect("explicit pg binding");
        assert_eq!(pg_default, pg_explicit);
        assert_eq!(
            pg_default.primary_target,
            "db.example.com:5432|sslmode=prefer"
        );

        let pg_strict = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": 5432, "sslmode": "verify-full"}),
        )
        .expect("verify-full pg");
        let pg_port_redirect = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": 9999, "sslmode": "verify-full"}),
        )
        .expect("redirected port pg");
        let pg_ssl_disable = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": 5432, "sslmode": "disable"}),
        )
        .expect("disable sslmode pg");
        let pg_ssl_prefer = extract_secret_target_binding(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": 5432, "sslmode": "prefer"}),
        )
        .expect("prefer sslmode pg");
        assert_ne!(pg_strict, pg_port_redirect);
        assert_ne!(pg_strict, pg_ssl_disable);
        assert_ne!(pg_strict, pg_ssl_prefer);

        // Malformed port or non-string sslmode fails closed.
        for bad_cfg in [
            json!({"host": "127.0.0.1", "port": 0}),
            json!({"host": "127.0.0.1", "port": 70000}),
            json!({"host": "127.0.0.1", "port": "not-a-port"}),
            json!({"host": "127.0.0.1", "port": true}),
            json!({"host": "127.0.0.1", "sslmode": 123}),
        ] {
            assert!(
                extract_secret_target_binding(
                    ProbeJobTargetKind::Connection,
                    "postgres",
                    None,
                    &bad_cfg,
                )
                .is_none(),
                "expected fail-closed binding for {bad_cfg}"
            );
        }

        // target_endpoint_changed detects port (int/string) and sslmode mutations,
        // while allowing equivalent representations and non-endpoint metadata updates.
        let base_pg =
            json!({"host": "127.0.0.1", "port": 5432, "database": "app", "sslmode": "verify-full"});
        assert!(!target_endpoint_changed(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &base_pg,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": "5432", "database": "app_renamed", "sslmode": "VERIFY-FULL"}),
        ));
        assert!(target_endpoint_changed(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &base_pg,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": 9999, "database": "app", "sslmode": "verify-full"}),
        ));
        assert!(target_endpoint_changed(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &base_pg,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": "9999", "database": "app", "sslmode": "verify-full"}),
        ));
        assert!(target_endpoint_changed(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &base_pg,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": 5432, "database": "app", "sslmode": "disable"}),
        ));
        assert!(target_endpoint_changed(
            ProbeJobTargetKind::Connection,
            "postgres",
            None,
            &base_pg,
            "postgres",
            None,
            &json!({"host": "127.0.0.1", "port": 5432, "database": "app"}),
        ));

        // ClickHouse scheme/port changes also trigger target_endpoint_changed.
        assert!(target_endpoint_changed(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"url": "https://127.0.0.1:8443", "database": "default"}),
            "clickhouse",
            None,
            &json!({"url": "http://127.0.0.1:8443", "database": "default"}),
        ));
        assert!(target_endpoint_changed(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            None,
            &json!({"url": "https://127.0.0.1:8443", "database": "default"}),
            "clickhouse",
            None,
            &json!({"url": "https://127.0.0.1:9999", "database": "default"}),
        ));
    }

    #[test]
    fn json_mask_and_xml_mask_validation_enforces_rules_and_deny_unknown_fields() {
        use crate::models::{ParseErrorFallback, PathRuleParam, TransformParams};

        // Unknown fields on TransformParams and PathRuleParam are rejected.
        assert!(
            serde_json::from_str::<TransformParams>(r#"{"unknown_key": true}"#).is_err(),
            "TransformParams must reject unknown fields"
        );
        assert!(
            serde_json::from_str::<PathRuleParam>(r#"{"path":"$.a","action":"null","bogus":123}"#)
                .is_err(),
            "PathRuleParam must reject unknown fields"
        );

        let valid_json = TransformParams {
            path_rules: Some(vec![PathRuleParam {
                path: "$.patient.ssn".to_owned(),
                action: ColumnAction::Redact,
                key_name: None,
                transform_params: Some(Box::new(TransformParams {
                    mask_char: Some("*".to_owned()),
                    keep_last: Some(4),
                    ..Default::default()
                })),
            }]),
            on_parse_error: Some(ParseErrorFallback::Null),
            ..Default::default()
        };
        validate_transform_params(
            ColumnAction::JsonMask,
            &valid_json,
            Some(PolicyEnvironment::LowerEnv),
            Some(ClassificationLabel::PhiDirect),
            "column `public.events.payload`",
        )
        .expect("valid json_mask passes lower-env validation");

        // Missing path_rules rejected.
        assert!(
            validate_transform_params(
                ColumnAction::JsonMask,
                &TransformParams::default(),
                Some(PolicyEnvironment::ProdAnalytics),
                Some(ClassificationLabel::Public),
                "column `public.events.payload`",
            )
            .is_err()
        );

        // Nested json_mask rejected.
        let nested = TransformParams {
            path_rules: Some(vec![PathRuleParam {
                path: "$.nested".to_owned(),
                action: ColumnAction::JsonMask,
                key_name: None,
                transform_params: None,
            }]),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::JsonMask,
                &nested,
                Some(PolicyEnvironment::ProdAnalytics),
                Some(ClassificationLabel::Public),
                "column `public.events.payload`",
            )
            .is_err()
        );

        // lower-env forbids on_parse_error: keep on phi.direct.
        let keep_fallback = TransformParams {
            path_rules: Some(vec![PathRuleParam {
                path: "/record/patient/ssn".to_owned(),
                action: ColumnAction::Null,
                key_name: None,
                transform_params: None,
            }]),
            on_parse_error: Some(ParseErrorFallback::Keep),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::XmlMask,
                &keep_fallback,
                Some(PolicyEnvironment::LowerEnv),
                Some(ClassificationLabel::PhiDirect),
                "column `public.events.doc`",
            )
            .is_err()
        );
    }

    #[test]
    fn parameterized_row_overrides_serde_and_validation() {
        use crate::models::ParseErrorFallback;

        // Mixed bare string and structured override objects deserialize cleanly without migration.
        let raw_json = json!({
            "tables": [{
                "schema_name": "clinical",
                "table_name": "encounters",
                "columns": [
                    {
                        "column": "notes",
                        "classification": "free_text_possible_phi",
                        "action": "redact",
                        "entity_type": null,
                        "key_name": null
                    },
                    {
                        "column": "payload",
                        "classification": "phi.direct",
                        "action": "null",
                        "entity_type": null,
                        "key_name": null
                    },
                    {
                        "column": "mrn",
                        "classification": "phi.direct",
                        "action": "tokenize",
                        "entity_type": null,
                        "key_name": "base-key"
                    }
                ],
                "rows": [
                    {
                        "exclude_when": null,
                        "when": "diagnosis_code RLIKE '^F'",
                        "column_overrides": {
                            "notes": {
                                "action": "redact",
                                "transform_params": {
                                    "mask_char": "*",
                                    "keep_last": 0
                                }
                            },
                            "payload": {
                                "action": "json_mask",
                                "transform_params": {
                                    "path_rules": [{
                                        "path": "$.patient.ssn",
                                        "action": "redact",
                                        "transform_params": { "mask_char": "*", "keep_last": 4 }
                                    }],
                                    "on_parse_error": "null"
                                }
                            },
                            "mrn": "null"
                        }
                    }
                ]
            }]
        });

        let def: PolicyDefinition = serde_json::from_value(raw_json)
            .expect("mixed bare & structured overrides deserialize");
        validate_policy_definition(PolicyEnvironment::LowerEnv, &def)
            .expect("valid parameterized row overrides pass lower-env validation");

        // Bare json_mask without transform_params.path_rules is rejected.
        let mut bare_json_mask =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        bare_json_mask.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("flag = 1".to_owned()),
            column_overrides: BTreeMap::from([(
                "col_a".to_owned(),
                RowColumnOverride::from(ColumnAction::JsonMask),
            )]),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::ProdAnalytics, &bare_json_mask),
            Err(ServerError::Validation(_))
        ));

        // Structured xml_mask with valid path_rules passes validation.
        let mut xml_override =
            single_col_policy(Some(ClassificationLabel::PhiDirect), ColumnAction::Null);
        xml_override.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("flag = 1".to_owned()),
            column_overrides: BTreeMap::from([(
                "col_a".to_owned(),
                RowColumnOverride::from(RowColumnOverrideSpec {
                    action: ColumnAction::XmlMask,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        path_rules: Some(vec![PathRuleParam {
                            path: "/record/patient/ssn".to_owned(),
                            action: ColumnAction::Null,
                            key_name: None,
                            transform_params: None,
                        }]),
                        on_parse_error: Some(ParseErrorFallback::Null),
                        ..Default::default()
                    }),
                    preset_id: None,
                }),
            )]),
        });
        validate_policy_definition(PolicyEnvironment::LowerEnv, &xml_override)
            .expect("xml_mask override with valid path_rules passes");

        // key_name on non-keyed action (redact) is rejected.
        let mut bad_key = single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        bad_key.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("flag = 1".to_owned()),
            column_overrides: BTreeMap::from([(
                "col_a".to_owned(),
                RowColumnOverride::from(RowColumnOverrideSpec {
                    action: ColumnAction::Redact,
                    key_name: Some("unexpected-key".to_owned()),
                    transform_params: None,
                    preset_id: None,
                }),
            )]),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::ProdAnalytics, &bad_key),
            Err(ServerError::Validation(_))
        ));

        // lower-env forbids redact keep_last > 4 on phi.direct in row overrides.
        let mut bad_keep_last =
            single_col_policy(Some(ClassificationLabel::PhiDirect), ColumnAction::Null);
        bad_keep_last.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("flag = 1".to_owned()),
            column_overrides: BTreeMap::from([(
                "col_a".to_owned(),
                RowColumnOverride::from(RowColumnOverrideSpec {
                    action: ColumnAction::Redact,
                    key_name: None,
                    transform_params: Some(TransformParams {
                        mask_char: Some("*".to_owned()),
                        keep_last: Some(6),
                        ..Default::default()
                    }),
                    preset_id: None,
                }),
            )]),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &bad_keep_last),
            Err(ServerError::Validation(_))
        ));
    }

    #[test]
    fn row_rule_predicates_are_validated_with_row_predicate_parser() {
        // Invalid syntax in `when` is rejected with ServerError::Validation.
        let mut invalid_when =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        invalid_when.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("col_a LIKE 'foo%'".to_owned()),
            column_overrides: BTreeMap::from([("col_a".to_owned(), ColumnAction::Null.into())]),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &invalid_when),
            Err(ServerError::Validation(msg)) if msg.contains("row rule #1") && msg.contains("`when`")
        ));

        // Invalid syntax in `exclude_when` is rejected with ServerError::Validation.
        let mut invalid_exclude =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        invalid_exclude.tables[0].rows.push(PolicyRowRule {
            exclude_when: Some("col_a RLIKE '(?=lookahead)'".to_owned()),
            when: None,
            column_overrides: BTreeMap::new(),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &invalid_exclude),
            Err(ServerError::Validation(msg)) if msg.contains("row rule #1") && msg.contains("`exclude_when`")
        ));

        // Blank `when` or `exclude_when` strings are rejected with ServerError::Validation.
        let mut blank_exclude =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        blank_exclude.tables[0].rows.push(PolicyRowRule {
            exclude_when: Some("   ".to_owned()),
            when: None,
            column_overrides: BTreeMap::new(),
        });
        assert!(matches!(
            validate_policy_definition(PolicyEnvironment::LowerEnv, &blank_exclude),
            Err(ServerError::Validation(msg)) if msg.contains("row rule #1") && msg.contains("`exclude_when`")
        ));

        // Valid `when` and `exclude_when` predicates (including Rust RLIKE) pass validation.
        let mut valid_rules =
            single_col_policy(Some(ClassificationLabel::Public), ColumnAction::Keep);
        valid_rules.tables[0].rows.push(PolicyRowRule {
            exclude_when: Some("col_a RLIKE '(?i)^TEST-[0-9]+$'".to_owned()),
            when: None,
            column_overrides: BTreeMap::new(),
        });
        valid_rules.tables[0].rows.push(PolicyRowRule {
            exclude_when: None,
            when: Some("col_a IN ('A', 'B') AND col_a IS NOT NULL".to_owned()),
            column_overrides: BTreeMap::from([("col_a".to_owned(), ColumnAction::Null.into())]),
        });
        validate_policy_definition(PolicyEnvironment::LowerEnv, &valid_rules)
            .expect("valid row rule predicates pass validation");
    }

    #[test]
    fn lower_env_semi_structured_forbids_cast_and_generalize_on_phi_direct_and_free_text() {
        use crate::models::{LogicalTypeParam, ParseErrorFallback, PathRuleParam, TransformParams};
        use unbak_policy::GeneralizeMode;

        let forbidden_sub_rules = [
            (
                ColumnAction::Cast,
                Some(Box::new(TransformParams {
                    target_type: Some(LogicalTypeParam::Utf8),
                    ..Default::default()
                })),
            ),
            (
                ColumnAction::Generalize,
                Some(Box::new(TransformParams {
                    mode: Some(GeneralizeMode::YearOnly),
                    ..Default::default()
                })),
            ),
        ];
        let protected_labels = [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
        ];
        let allowed_lower_env_labels = [
            ClassificationLabel::PhiQuasi,
            ClassificationLabel::Pii,
            ClassificationLabel::Confidential,
            ClassificationLabel::Public,
        ];

        for (parent_action, path) in [
            (ColumnAction::JsonMask, "$.patient.ssn"),
            (ColumnAction::XmlMask, "/record/patient/ssn"),
        ] {
            for (sub_action, sub_params) in &forbidden_sub_rules {
                let params = TransformParams {
                    path_rules: Some(vec![
                        PathRuleParam {
                            path: path.to_owned(),
                            action: ColumnAction::Null,
                            key_name: None,
                            transform_params: None,
                        },
                        PathRuleParam {
                            path: path.to_owned(),
                            action: *sub_action,
                            key_name: None,
                            transform_params: sub_params.clone(),
                        },
                    ]),
                    on_parse_error: Some(ParseErrorFallback::Null),
                    ..Default::default()
                };

                for label in protected_labels {
                    let err = validate_transform_params(
                        parent_action,
                        &params,
                        Some(PolicyEnvironment::LowerEnv),
                        Some(label),
                        "column `dbo.patients.payload`",
                    )
                    .expect_err("lower-env must reject forbidden semi-structured sub-rule");
                    let msg = err.to_string();
                    assert!(
                        msg.contains(sub_action.as_str())
                            && msg.contains(parent_action.as_str())
                            && msg.contains(label.as_str())
                            && msg.contains("path_rules[1]"),
                        "unexpected validation error message: {msg}"
                    );

                    // prod-analytics continues to allow cast and generalize sub-rules.
                    validate_transform_params(
                        parent_action,
                        &params,
                        Some(PolicyEnvironment::ProdAnalytics),
                        Some(label),
                        "column `dbo.patients.payload`",
                    )
                    .expect("prod-analytics allows cast/generalize sub-rules");
                }

                for label in allowed_lower_env_labels {
                    validate_transform_params(
                        parent_action,
                        &params,
                        Some(PolicyEnvironment::LowerEnv),
                        Some(label),
                        "column `dbo.patients.payload`",
                    )
                    .expect("lower-env allows cast/generalize sub-rules on non-direct-PHI labels");
                }
            }
        }
    }

    #[test]
    fn semi_structured_validation_preserves_bounds_and_path_error_messages() {
        use crate::models::{PathRuleParam, TransformParams};

        let empty_rules = TransformParams {
            path_rules: Some(Vec::new()),
            ..Default::default()
        };
        let err = validate_transform_params(
            ColumnAction::JsonMask,
            &empty_rules,
            Some(PolicyEnvironment::ProdAnalytics),
            Some(ClassificationLabel::Public),
            "column `public.events.payload`",
        )
        .expect_err("empty path_rules rejected");
        assert_eq!(
            err.to_string(),
            "validation error: column `public.events.payload` `json_mask` requires at least one entry in `path_rules`"
        );

        let too_many = TransformParams {
            path_rules: Some(
                (0..=unbak_policy::MAX_PATH_RULES)
                    .map(|i| PathRuleParam {
                        path: format!("$.f{i}"),
                        action: ColumnAction::Null,
                        key_name: None,
                        transform_params: None,
                    })
                    .collect(),
            ),
            ..Default::default()
        };
        let err = validate_transform_params(
            ColumnAction::JsonMask,
            &too_many,
            Some(PolicyEnvironment::ProdAnalytics),
            Some(ClassificationLabel::Public),
            "column `public.events.payload`",
        )
        .expect_err("excessive path_rules rejected");
        assert_eq!(
            err.to_string(),
            format!(
                "validation error: column `public.events.payload` `json_mask` exceeds maximum of {} path rules (got {})",
                unbak_policy::MAX_PATH_RULES,
                unbak_policy::MAX_PATH_RULES + 1
            )
        );

        let bad_xpath = TransformParams {
            path_rules: Some(vec![PathRuleParam {
                path: "not/rooted".to_owned(),
                action: ColumnAction::Null,
                key_name: None,
                transform_params: None,
            }]),
            ..Default::default()
        };
        let err = validate_transform_params(
            ColumnAction::XmlMask,
            &bad_xpath,
            Some(PolicyEnvironment::ProdAnalytics),
            Some(ClassificationLabel::Public),
            "column `public.events.doc`",
        )
        .expect_err("invalid xpath rejected");
        assert!(
            err.to_string().starts_with(
                "validation error: column `public.events.doc` path_rules[0] invalid XPath:"
            ),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn semi_structured_validation_preserves_lower_env_error_messages() {
        use crate::models::{ParseErrorFallback, PathRuleParam, TransformParams};

        let secret_redact_fallback = TransformParams {
            path_rules: Some(vec![PathRuleParam {
                path: "$.token".to_owned(),
                action: ColumnAction::Null,
                key_name: None,
                transform_params: None,
            }]),
            on_parse_error: Some(ParseErrorFallback::Redact),
            ..Default::default()
        };
        let err = validate_transform_params(
            ColumnAction::JsonMask,
            &secret_redact_fallback,
            Some(PolicyEnvironment::LowerEnv),
            Some(ClassificationLabel::Secret),
            "column `public.events.payload`",
        )
        .expect_err("secret redact fallback rejected in lower-env");
        assert_eq!(
            err.to_string(),
            "validation error: lower-env policy forbids `on_parse_error: redact` for `json_mask` on secret column `public.events.payload`"
        );

        let secret_redact_sub = TransformParams {
            path_rules: Some(vec![PathRuleParam {
                path: "$.token".to_owned(),
                action: ColumnAction::Redact,
                key_name: None,
                transform_params: None,
            }]),
            ..Default::default()
        };
        let err = validate_transform_params(
            ColumnAction::JsonMask,
            &secret_redact_sub,
            Some(PolicyEnvironment::LowerEnv),
            Some(ClassificationLabel::Secret),
            "column `public.events.payload`",
        )
        .expect_err("secret redact sub-rule rejected in lower-env");
        assert_eq!(
            err.to_string(),
            "validation error: lower-env policy forbids `redact` sub-rule in `json_mask` on secret column `public.events.payload` path_rules[0]"
        );

        let phi_keep_sub = TransformParams {
            path_rules: Some(vec![PathRuleParam {
                path: "$.note".to_owned(),
                action: ColumnAction::Keep,
                key_name: None,
                transform_params: None,
            }]),
            ..Default::default()
        };
        let err = validate_transform_params(
            ColumnAction::JsonMask,
            &phi_keep_sub,
            Some(PolicyEnvironment::LowerEnv),
            Some(ClassificationLabel::FreeTextPossiblePhi),
            "column `public.events.payload`",
        )
        .expect_err("free_text_possible_phi keep sub-rule rejected in lower-env");
        assert_eq!(
            err.to_string(),
            "validation error: lower-env policy forbids `keep` sub-rule in `json_mask` on free_text_possible_phi column `public.events.payload` path_rules[0]"
        );
    }

    fn sample_group_params() -> Vec<(ColumnAction, &'static str, crate::models::TransformParams)> {
        use crate::models::{LogicalTypeParam, ParseErrorFallback, PathRuleParam, TransformParams};
        use unbak_policy::{FakeKind, GeneralizeMode};

        vec![
            (
                ColumnAction::Redact,
                "mask_char/keep_last",
                TransformParams {
                    mask_char: Some("*".to_owned()),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::Redact,
                "mask_char/keep_last",
                TransformParams {
                    keep_last: Some(2),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::Tokenize,
                "format_preserving",
                TransformParams {
                    format_preserving: Some(true),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::Fake,
                "kind",
                TransformParams {
                    kind: Some(FakeKind::FirstName),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::Fake,
                "link_group",
                TransformParams {
                    link_group: Some("person".to_owned()),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::Fake,
                "kind/link_group",
                TransformParams {
                    kind: Some(FakeKind::FirstName),
                    link_group: Some("person".to_owned()),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::DateShift,
                "max_days/generalize_over_89",
                TransformParams {
                    max_days: Some(30),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::DateShift,
                "max_days/generalize_over_89",
                TransformParams {
                    generalize_over_89: Some(true),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::Generalize,
                "mode",
                TransformParams {
                    mode: Some(GeneralizeMode::YearOnly),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::Cast,
                "target_type",
                TransformParams {
                    target_type: Some(LogicalTypeParam::Utf8),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::JsonMask,
                "path_rules/on_parse_error",
                TransformParams {
                    path_rules: Some(vec![PathRuleParam {
                        path: "$.field".to_owned(),
                        action: ColumnAction::Null,
                        key_name: None,
                        transform_params: None,
                    }]),
                    ..Default::default()
                },
            ),
            (
                ColumnAction::JsonMask,
                "path_rules/on_parse_error",
                TransformParams {
                    on_parse_error: Some(ParseErrorFallback::Null),
                    ..Default::default()
                },
            ),
        ]
    }

    #[test]
    fn validate_transform_params_rejects_any_param_for_parameterless_actions() {
        use crate::models::TransformParams;

        let parameterless = [ColumnAction::Keep, ColumnAction::Drop, ColumnAction::Null];
        let samples = sample_group_params();

        for action in parameterless {
            validate_transform_params(
                action,
                &TransformParams::default(),
                None,
                None,
                "column `public.t.c`",
            )
            .expect("empty params should succeed for parameterless action");

            for (_, _, params) in &samples {
                let err =
                    validate_transform_params(action, params, None, None, "column `public.t.c`")
                        .expect_err("non-empty params should be rejected for parameterless action");
                assert_eq!(
                    err.to_string(),
                    format!(
                        "validation error: column `public.t.c` sets `transform_params`, which is not valid for action `{}`",
                        action.as_str()
                    )
                );
            }
        }
    }

    #[test]
    fn validate_transform_params_rejects_every_cross_action_pair_and_fake_labels() {
        let parameterized_actions = [
            ColumnAction::Redact,
            ColumnAction::Tokenize,
            ColumnAction::Fake,
            ColumnAction::DateShift,
            ColumnAction::Generalize,
            ColumnAction::Cast,
            ColumnAction::JsonMask,
            ColumnAction::XmlMask,
        ];
        let samples = sample_group_params();

        let same_group = |a: ColumnAction, b: ColumnAction| {
            a == b
                || matches!(
                    (a, b),
                    (ColumnAction::JsonMask, ColumnAction::XmlMask)
                        | (ColumnAction::XmlMask, ColumnAction::JsonMask)
                )
        };

        for action in parameterized_actions {
            for (owner_action, expected_label, params) in &samples {
                if same_group(action, *owner_action) {
                    continue;
                }
                let err =
                    validate_transform_params(action, params, None, None, "column `public.t.c`")
                        .expect_err("cross-action parameter should be rejected");
                assert_eq!(
                    err.to_string(),
                    format!(
                        "validation error: column `public.t.c` sets `{expected_label}`, which is not valid for action `{}`",
                        action.as_str()
                    )
                );
            }
        }
    }

    #[test]
    fn validate_transform_params_preserves_multi_field_precedence_order() {
        use crate::models::{LogicalTypeParam, ParseErrorFallback, PathRuleParam, TransformParams};
        use unbak_policy::{FakeKind, GeneralizeMode};

        let all_set = TransformParams {
            mask_char: Some("*".to_owned()),
            keep_last: Some(2),
            format_preserving: Some(true),
            min_int: None,
            max_int: None,
            kind: Some(FakeKind::FirstName),
            link_group: Some("person".to_owned()),
            email_domain: None,
            max_days: Some(30),
            generalize_over_89: Some(true),
            mode: Some(GeneralizeMode::YearOnly),
            target_type: Some(LogicalTypeParam::Utf8),
            path_rules: Some(vec![PathRuleParam {
                path: "$.field".to_owned(),
                action: ColumnAction::Null,
                key_name: None,
                transform_params: None,
            }]),
            on_parse_error: Some(ParseErrorFallback::Null),
            preserve_case: None,
            consistent: None,
            regex_rules: None,
            replace_all: None,
            on_no_match: None,
            find: None,
            replace: None,
            use_regex: None,
            noise_mode: None,
            scale: None,
            min: None,
            max: None,
            percent_true: None,
            value: None,
            preserve_nulls: None,
            values: None,
            max_categories: None,
            partition_by: None,
            max_partitions: None,
            differential_privacy: None,
            dp_epsilon: None,
            dp_min_category_count: None,
            consistent_with: None,
            start: None,
            step: None,
            template: None,
            on_null_reference: None,
            epsilon: None,
            min_partition_size: None,
            expression: None,
            algebraic_on_null: None,
            on_divide_by_zero: None,
            child_table: None,
            child_column: None,
            child_key_columns: None,
            parent_key_columns: None,
            foreign_key_name: None,
            on_empty_group: None,
            delimiter: None,
            quote_char: None,
            preserve_quotes: None,
            index_rules: None,
            default_rule: None,
            sequence_group: None,
            sequence_order: None,
            role: None,
            geo_group: None,
            grid_size_km: None,
            min_cell_count: None,
            start_timestamp: None,
            end_timestamp: None,
            element_rule: None,
            preserve_null_elements: None,
            on_element_error: None,
        };

        // For JsonMask, peel off each preceding disallowed group in exact precedence order.
        let mut params = all_set.clone();
        let expected_sequence = [
            "mask_char/keep_last",
            "format_preserving",
            "kind/link_group",
            "kind",
            "link_group",
            "max_days/generalize_over_89",
            "mode",
            "target_type",
        ];

        for expected_label in expected_sequence {
            let err = validate_transform_params(
                ColumnAction::JsonMask,
                &params,
                None,
                None,
                "column `public.t.c`",
            )
            .expect_err("disallowed parameter should be rejected in precedence order");
            assert_eq!(
                err.to_string(),
                format!(
                    "validation error: column `public.t.c` sets `{expected_label}`, which is not valid for action `json_mask`"
                )
            );

            match expected_label {
                "mask_char/keep_last" => {
                    params.mask_char = None;
                    params.keep_last = None;
                }
                "format_preserving" => {
                    params.format_preserving = None;
                }
                "kind/link_group" => {
                    params.link_group = None;
                }
                "kind" => {
                    params.kind = None;
                    params.link_group = Some("person".to_owned());
                }
                "link_group" => {
                    params.link_group = None;
                }
                "max_days/generalize_over_89" => {
                    params.max_days = None;
                    params.generalize_over_89 = None;
                }
                "mode" => {
                    params.mode = None;
                }
                "target_type" => {
                    params.target_type = None;
                }
                other => panic!("unexpected label {other}"),
            }
        }

        // Once only semi-structured fields remain, JsonMask succeeds.
        validate_transform_params(
            ColumnAction::JsonMask,
            &params,
            None,
            None,
            "column `public.t.c`",
        )
        .expect("json_mask should succeed once only semi-structured fields remain");

        // For Redact, its own group is skipped so Tokenize wins first, and SemiStructured is last.
        let err = validate_transform_params(
            ColumnAction::Redact,
            &all_set,
            None,
            None,
            "column `public.t.c`",
        )
        .expect_err("redact should skip its own group and report format_preserving first");
        assert_eq!(
            err.to_string(),
            "validation error: column `public.t.c` sets `format_preserving`, which is not valid for action `redact`"
        );

        let err = validate_transform_params(
            ColumnAction::Redact,
            &params,
            None,
            None,
            "column `public.t.c`",
        )
        .expect_err("redact should report path_rules/on_parse_error when only semi-structured fields remain");
        assert_eq!(
            err.to_string(),
            "validation error: column `public.t.c` sets `path_rules/on_parse_error`, which is not valid for action `redact`"
        );
    }

    #[test]
    fn validate_character_scramble_and_regex_mask_rules_and_presets() {
        use crate::models::{
            NoMatchFallback, RegexCaptureGroupParam, RegexRuleParam, TransformParams,
        };

        // character_scramble: unkeyed rejects key_name in presets; consistent: true allows key_name.
        assert!(
            validate_custom_transform_preset(
                "Scramble Unkeyed",
                "desc",
                ColumnAction::CharacterScramble,
                None,
                Some(&TransformParams {
                    preserve_case: Some(true),
                    consistent: Some(false),
                    ..Default::default()
                }),
            )
            .is_ok()
        );
        assert!(
            validate_custom_transform_preset(
                "Scramble Unkeyed With Key",
                "desc",
                ColumnAction::CharacterScramble,
                Some("k1"),
                Some(&TransformParams {
                    preserve_case: Some(true),
                    consistent: Some(false),
                    ..Default::default()
                }),
            )
            .is_err()
        );
        assert!(
            validate_custom_transform_preset(
                "Scramble Consistent With Key",
                "desc",
                ColumnAction::CharacterScramble,
                Some("k1"),
                Some(&TransformParams {
                    preserve_case: Some(true),
                    consistent: Some(true),
                    ..Default::default()
                }),
            )
            .is_ok()
        );

        // regex_mask: requires regex_rules, validates capture-group arity, rejects nesting, and enforces lower-env guardrails.
        assert!(
            validate_custom_transform_preset(
                "Regex Missing Params",
                "desc",
                ColumnAction::RegexMask,
                None,
                None,
            )
            .is_err()
        );

        let valid_regex_params = TransformParams {
            regex_rules: Some(vec![RegexRuleParam {
                pattern: r"^ProductId:([0-9]{3})-BuyerId:([0-9]{3})$".to_owned(),
                groups: vec![
                    RegexCaptureGroupParam {
                        action: ColumnAction::CharacterScramble,
                        key_name: None,
                        transform_params: Some(Box::new(TransformParams {
                            preserve_case: Some(true),
                            ..Default::default()
                        })),
                    },
                    RegexCaptureGroupParam {
                        action: ColumnAction::Redact,
                        key_name: None,
                        transform_params: Some(Box::new(TransformParams {
                            mask_char: Some("*".to_owned()),
                            keep_last: Some(0),
                            ..Default::default()
                        })),
                    },
                ],
            }]),
            replace_all: Some(true),
            on_no_match: Some(NoMatchFallback::Null),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::RegexMask,
                &valid_regex_params,
                Some(PolicyEnvironment::LowerEnv),
                Some(ClassificationLabel::PhiDirect),
                "column `dbo.orders.ref`",
            )
            .is_ok()
        );

        // find_and_replace: requires non-empty find, validates regex when use_regex is true,
        // allows empty replace, and is forbidden on sensitive labels in lower-env.
        assert!(
            validate_custom_transform_preset(
                "FindAndReplace Missing Params",
                "desc",
                ColumnAction::FindAndReplace,
                None,
                None,
            )
            .is_err()
        );
        assert!(
            validate_custom_transform_preset(
                "FindAndReplace Empty Find",
                "desc",
                ColumnAction::FindAndReplace,
                None,
                Some(&TransformParams {
                    find: Some(String::new()),
                    replace: Some("staging".to_owned()),
                    use_regex: Some(false),
                    ..Default::default()
                }),
            )
            .is_err()
        );
        assert!(
            validate_custom_transform_preset(
                "FindAndReplace Invalid Regex",
                "desc",
                ColumnAction::FindAndReplace,
                None,
                Some(&TransformParams {
                    find: Some("[unclosed".to_owned()),
                    replace: Some("staging".to_owned()),
                    use_regex: Some(true),
                    ..Default::default()
                }),
            )
            .is_err()
        );
        assert!(
            validate_custom_transform_preset(
                "FindAndReplace Valid Literal",
                "desc",
                ColumnAction::FindAndReplace,
                None,
                Some(&TransformParams {
                    find: Some("prod.example.test".to_owned()),
                    replace: Some(String::new()),
                    use_regex: Some(false),
                    ..Default::default()
                }),
            )
            .is_ok()
        );
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
        ] {
            assert!(is_lower_env_action_forbidden(
                label,
                ColumnAction::FindAndReplace
            ));
        }
        assert!(!is_lower_env_action_forbidden(
            ClassificationLabel::Confidential,
            ColumnAction::FindAndReplace
        ));

        // lower-env rejects on_no_match: keep on phi.direct.
        let mut unsafe_fallback = valid_regex_params.clone();
        unsafe_fallback.on_no_match = Some(NoMatchFallback::Keep);
        assert!(
            validate_transform_params(
                ColumnAction::RegexMask,
                &unsafe_fallback,
                Some(PolicyEnvironment::LowerEnv),
                Some(ClassificationLabel::PhiDirect),
                "column `dbo.orders.ref`",
            )
            .is_err()
        );

        // Capture-group arity mismatch is rejected.
        let mut bad_arity = valid_regex_params;
        bad_arity.regex_rules.as_mut().expect("rules")[0]
            .groups
            .pop();
        assert!(
            validate_transform_params(
                ColumnAction::RegexMask,
                &bad_arity,
                Some(PolicyEnvironment::LowerEnv),
                Some(ClassificationLabel::PhiDirect),
                "column `dbo.orders.ref`",
            )
            .is_err()
        );
    }

    #[test]
    fn truncate_utf8_bytes_handles_small_budgets_and_multibyte_boundaries() {
        // Within budget: returned unchanged.
        assert_eq!(truncate_utf8_bytes("hello", 5), "hello");
        assert_eq!(truncate_utf8_bytes("é", 2), "é");
        assert_eq!(truncate_utf8_bytes("", 0), "");

        // max_bytes = 0, 1, 2 (no ellipsis budget).
        assert_eq!(truncate_utf8_bytes("abcdef", 0), "");
        assert_eq!(truncate_utf8_bytes("abcdef", 1), "a");
        assert_eq!(truncate_utf8_bytes("abcdef", 2), "ab");
        // First character wider than max_bytes produces empty string.
        assert_eq!(truncate_utf8_bytes("éx", 0), "");
        assert_eq!(truncate_utf8_bytes("éx", 1), "");
        assert_eq!(truncate_utf8_bytes("éx", 2), "é");
        assert_eq!(truncate_utf8_bytes("😀x", 1), "");
        assert_eq!(truncate_utf8_bytes("😀x", 2), "");
        // ASCII followed by 2-byte char with budget 2 keeps only the ASCII prefix.
        assert_eq!(truncate_utf8_bytes("aé", 2), "a");

        // max_bytes = 3 when input exceeds 3 bytes yields only "...".
        assert_eq!(truncate_utf8_bytes("abcd", 3), "...");
        assert_eq!(truncate_utf8_bytes("éé", 3), "...");
        assert_eq!(truncate_utf8_bytes("😀", 3), "...");

        // Multi-byte characters straddling max_bytes - 3 step back cleanly.
        // "a" (1) + "é" (2) + "😀" (4) + "z" (1) = 8 bytes.
        let mixed = "aé😀z";
        // max_bytes = 4 -> prefix budget 1 -> "a..." (4 bytes).
        assert_eq!(truncate_utf8_bytes(mixed, 4), "a...");
        // max_bytes = 5 -> prefix budget 2 -> cuts inside "é" -> steps back to 1 -> "a...".
        assert_eq!(truncate_utf8_bytes(mixed, 5), "a...");
        // max_bytes = 6 -> prefix budget 3 -> lands cleanly after "é" -> "aé...".
        assert_eq!(truncate_utf8_bytes(mixed, 6), "aé...");
        // max_bytes = 7 -> prefix budget 4 -> cuts inside "😀" -> steps back to 3 -> "aé...".
        assert_eq!(truncate_utf8_bytes(mixed, 7), "aé...");
        // max_bytes = 8 -> fits without truncation.
        assert_eq!(truncate_utf8_bytes(mixed, 8), mixed);

        // 3-byte CJK character straddling prefix budget.
        // "ab" (2) + "漢" (3) + "cd" (2) = 7 bytes.
        let cjk = "ab漢cd";
        assert_eq!(truncate_utf8_bytes(cjk, 6), "ab...");
    }

    #[test]
    fn validate_policy_column_comment_length_and_normalization() {
        assert_eq!(
            normalize_policy_column_comment(Some("  Keep deterministic joins  ")),
            Some("Keep deterministic joins".to_owned())
        );
        assert_eq!(normalize_policy_column_comment(Some("   \n\t  ")), None);
        assert_eq!(normalize_policy_column_comment(None), None);

        let make_def = |comment: Option<String>| PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "mrn".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::PhiDirect),
                    action: ColumnAction::Tokenize,
                    entity_type: None,
                    key_name: Some("patient-key".to_owned()),
                    transform_params: None,
                    preset_id: None,
                    comment,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: vec![],
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        assert!(
            validate_policy_definition(
                PolicyEnvironment::LowerEnv,
                &make_def(Some("a".repeat(MAX_POLICY_COLUMN_COMMENT_LEN)))
            )
            .is_ok()
        );

        let err = validate_policy_definition(
            PolicyEnvironment::LowerEnv,
            &make_def(Some("a".repeat(MAX_POLICY_COLUMN_COMMENT_LEN + 1))),
        )
        .expect_err("over-length comment must fail validation");
        assert!(err.to_string().contains(&format!(
            "at most {MAX_POLICY_COLUMN_COMMENT_LEN} characters"
        )));
    }

    #[test]
    fn key_name_validation_errors_list_all_supported_actions() {
        let assert_lists_all = |msg: &str| {
            for expected in [
                "`tokenize`",
                "`fake`",
                "`date_shift`",
                "`character_scramble`",
                "`noise`",
                "`categorical`",
                "`custom_categorical`",
                "`consistent: true`",
            ] {
                assert!(
                    msg.contains(expected),
                    "expected key_name error to mention {expected}, got: {msg}"
                );
            }
        };

        // 1. Transform preset site
        let preset_err = validate_custom_transform_preset(
            "bad-key-preset",
            "test",
            ColumnAction::Redact,
            Some("my-key"),
            None,
        )
        .expect_err("redact preset with key_name must fail");
        assert_lists_all(&preset_err.to_string());

        // 2. Row rule override site
        let row_override_def = PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "status".to_owned(),
                    output_name: None,
                    classification: None,
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: vec![crate::models::PolicyRowRule {
                    when: Some("status = 'VIP'".to_owned()),
                    exclude_when: None,
                    column_overrides: std::collections::BTreeMap::from([(
                        "status".to_owned(),
                        crate::models::RowColumnOverride::Detailed(Box::new(
                            crate::models::RowColumnOverrideSpec {
                                action: ColumnAction::Redact,
                                key_name: Some("my-key".to_owned()),
                                transform_params: None,
                                preset_id: None,
                            },
                        )),
                    )]),
                }],
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };
        let row_err =
            validate_policy_definition(PolicyEnvironment::ProdAnalytics, &row_override_def)
                .expect_err("row override redact with key_name must fail");
        assert_lists_all(&row_err.to_string());

        // 3. JSON/XML path rule site
        let path_rule_params = TransformParams {
            path_rules: Some(vec![crate::models::PathRuleParam {
                path: "$.tier".to_owned(),
                action: ColumnAction::Redact,
                key_name: Some("my-key".to_owned()),
                transform_params: None,
            }]),
            on_parse_error: Some(unbak_policy::ParseErrorFallback::Null),
            ..TransformParams::default()
        };
        let path_err = validate_transform_params(
            ColumnAction::JsonMask,
            &path_rule_params,
            Some(PolicyEnvironment::ProdAnalytics),
            None,
            "column `dbo.Patients.payload`",
        )
        .expect_err("path rule redact with key_name must fail");
        assert_lists_all(&path_err.to_string());

        // 4. Regex capture group site
        let regex_params = TransformParams {
            regex_rules: Some(vec![crate::models::RegexRuleParam {
                pattern: "Tier:([A-Z]+)".to_owned(),
                groups: vec![crate::models::RegexCaptureGroupParam {
                    action: ColumnAction::Redact,
                    key_name: Some("my-key".to_owned()),
                    transform_params: None,
                }],
            }]),
            replace_all: Some(true),
            on_no_match: Some(unbak_policy::NoMatchFallback::Null),
            ..TransformParams::default()
        };
        let regex_err = validate_transform_params(
            ColumnAction::RegexMask,
            &regex_params,
            Some(PolicyEnvironment::ProdAnalytics),
            None,
            "column `dbo.Patients.note`",
        )
        .expect_err("regex group redact with key_name must fail");
        assert_lists_all(&regex_err.to_string());
    }

    #[test]
    fn forbidden_actions_for_column_includes_categorical_and_covers_all_variants() {
        assert_eq!(
            forbidden_actions_for_column(
                PolicyEnvironment::LowerEnv,
                Some(ClassificationLabel::PhiDirect)
            ),
            vec![
                ColumnAction::Keep,
                ColumnAction::Generalize,
                ColumnAction::Cast,
                ColumnAction::FindAndReplace,
                ColumnAction::Noise,
                ColumnAction::EventTimestamps,
            ]
        );
        assert_eq!(
            forbidden_actions_for_column(
                PolicyEnvironment::LowerEnv,
                Some(ClassificationLabel::FreeTextPossiblePhi)
            ),
            vec![
                ColumnAction::Keep,
                ColumnAction::Generalize,
                ColumnAction::Cast,
                ColumnAction::FindAndReplace,
                ColumnAction::Noise,
                ColumnAction::EventTimestamps,
            ]
        );
        assert_eq!(
            forbidden_actions_for_column(
                PolicyEnvironment::LowerEnv,
                Some(ClassificationLabel::Secret)
            ),
            vec![
                ColumnAction::Keep,
                ColumnAction::Redact,
                ColumnAction::Generalize,
                ColumnAction::Cast,
                ColumnAction::FindAndReplace,
                ColumnAction::Noise,
                ColumnAction::Categorical,
                ColumnAction::Continuous,
                ColumnAction::EventTimestamps,
                ColumnAction::Geo,
            ]
        );

        // Parameter-aware lower-env guardrails for `geo`:
        // min_cell_count >= 15 allowed on phi.direct / free_text_possible_phi; < 15 forbidden;
        // always forbidden on secret.
        let safe_geo = TransformParams {
            role: Some(unbak_policy::GeoRole::Latitude),
            geo_group: Some("patient_home".to_owned()),
            min_cell_count: Some(15),
            ..Default::default()
        };
        let weak_geo = TransformParams {
            role: Some(unbak_policy::GeoRole::Latitude),
            geo_group: Some("patient_home".to_owned()),
            min_cell_count: Some(14),
            ..Default::default()
        };
        assert!(!is_lower_env_action_forbidden_with_params(
            ClassificationLabel::PhiDirect,
            ColumnAction::Geo,
            Some(&safe_geo)
        ));
        assert!(is_lower_env_action_forbidden_with_params(
            ClassificationLabel::PhiDirect,
            ColumnAction::Geo,
            Some(&weak_geo)
        ));
        assert!(is_lower_env_action_forbidden_with_params(
            ClassificationLabel::Secret,
            ColumnAction::Geo,
            Some(&safe_geo)
        ));

        // Parameter-aware lower-env guardrails for `categorical`:
        // blocked without DP or with weak DP bounds; allowed with DP enabled,
        // dp_min_category_count >= 15, and dp_epsilon <= 2.0 on phi.direct / free_text_possible_phi;
        // always blocked on secret.
        let safe_dp = TransformParams {
            differential_privacy: Some(true),
            dp_epsilon: Some(unbak_policy::FiniteF64::new(1.0).expect("finite")),
            dp_min_category_count: Some(15),
            ..Default::default()
        };
        let high_eps_dp = TransformParams {
            differential_privacy: Some(true),
            dp_epsilon: Some(unbak_policy::FiniteF64::new(2.5).expect("finite")),
            dp_min_category_count: Some(15),
            ..Default::default()
        };
        let low_count_dp = TransformParams {
            differential_privacy: Some(true),
            dp_epsilon: Some(unbak_policy::FiniteF64::new(1.0).expect("finite")),
            dp_min_category_count: Some(10),
            ..Default::default()
        };
        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
        ] {
            assert!(is_lower_env_action_forbidden_with_params(
                label,
                ColumnAction::Categorical,
                None
            ));
            assert!(is_lower_env_action_forbidden_with_params(
                label,
                ColumnAction::Categorical,
                Some(&high_eps_dp)
            ));
            assert!(is_lower_env_action_forbidden_with_params(
                label,
                ColumnAction::Categorical,
                Some(&low_count_dp)
            ));
            assert!(!is_lower_env_action_forbidden_with_params(
                label,
                ColumnAction::Categorical,
                Some(&safe_dp)
            ));
        }
        assert!(is_lower_env_action_forbidden_with_params(
            ClassificationLabel::Secret,
            ColumnAction::Categorical,
            Some(&safe_dp)
        ));

        for allowed_label in [
            None,
            Some(ClassificationLabel::PhiQuasi),
            Some(ClassificationLabel::Pii),
            Some(ClassificationLabel::Confidential),
            Some(ClassificationLabel::Public),
        ] {
            assert!(
                forbidden_actions_for_column(PolicyEnvironment::LowerEnv, allowed_label).is_empty(),
                "expected no forbidden actions in lower-env for {allowed_label:?}"
            );
        }

        for label in [
            ClassificationLabel::PhiDirect,
            ClassificationLabel::FreeTextPossiblePhi,
            ClassificationLabel::Secret,
            ClassificationLabel::PhiQuasi,
            ClassificationLabel::Pii,
            ClassificationLabel::Confidential,
            ClassificationLabel::Public,
        ] {
            assert!(
                forbidden_actions_for_column(PolicyEnvironment::ProdAnalytics, Some(label))
                    .is_empty(),
                "prod-analytics must not forbid actions for {label:?}"
            );

            let forbidden = forbidden_actions_for_column(PolicyEnvironment::LowerEnv, Some(label));
            for action in ColumnAction::ALL {
                assert_eq!(
                    forbidden.contains(&action),
                    is_lower_env_action_forbidden(label, action),
                    "forbidden_actions_for_column and is_lower_env_action_forbidden disagree for ({label:?}, {action:?})"
                );
            }
        }
    }

    #[test]
    fn validates_rule_pack_recommended_preset_id_references() {
        let builtin_id = builtin_transform_presets()[0].id;
        let custom_id = Uuid::new_v4();
        let unknown_id = Uuid::new_v4();

        let mut custom_presets = BTreeMap::new();
        custom_presets.insert(
            custom_id,
            TransformPresetRecord {
                workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
                id: custom_id,
                name: "Custom MRN Tokenize".to_owned(),
                description: "Tokenize MRN".to_owned(),
                action: ColumnAction::Tokenize,
                key_name: Some("patient-token-key".to_owned()),
                transform_params: None,
                built_in: false,
                created_by: None,
                updated_by: None,
                created_at: Timestamp::UNIX_EPOCH,
                updated_at: Timestamp::UNIX_EPOCH,
            },
        );

        let make_rule = |preset_id: Option<String>| unbak_classify::ColumnRule {
            id: "custom.mrn".to_owned(),
            description: "MRN".to_owned(),
            label: unbak_classify::SensitivityLabel::PhiDirect,
            name_pattern: "mrn".to_owned(),
            preferred_types: Vec::new(),
            required_types: Vec::new(),
            base_score: 0.9,
            type_match_bonus: 0.0,
            recommended_preset_id: preset_id,
        };

        // Valid built-in and custom preset IDs pass and get canonicalized.
        let mut valid_rules = vec![
            make_rule(Some(format!(" {} ", builtin_id))),
            make_rule(Some(custom_id.to_string())),
            make_rule(None),
        ];
        validate_rule_pack_preset_references(&mut valid_rules, &custom_presets)
            .expect("valid preset references must succeed");
        assert_eq!(
            valid_rules[0].recommended_preset_id.as_deref(),
            Some(builtin_id.to_string().as_str())
        );

        // Unknown UUID fails with BadRequest.
        let mut unknown_rules = vec![make_rule(Some(unknown_id.to_string()))];
        let err = validate_rule_pack_preset_references(&mut unknown_rules, &custom_presets)
            .expect_err("unknown preset UUID must fail");
        assert!(err.to_string().contains("unknown transform preset"));

        // Malformed UUID fails with BadRequest.
        let mut malformed_rules = vec![make_rule(Some("not-a-uuid".to_owned()))];
        let err = validate_rule_pack_preset_references(&mut malformed_rules, &custom_presets)
            .expect_err("malformed preset UUID must fail");
        assert!(err.to_string().contains("must be a valid UUID"));
    }

    #[test]
    fn validate_transform_params_checks_consistent_with_rules() {
        use crate::models::TransformParams;
        use unbak_policy::{FakeKind, FiniteF64, NoiseMode};

        // Allowed for character_scramble when consistent is true.
        assert!(
            validate_transform_params(
                ColumnAction::CharacterScramble,
                &TransformParams {
                    consistent: Some(true),
                    consistent_with: Some("account_id".to_owned()),
                    ..Default::default()
                },
                None,
                None,
                "column `public.t.c`",
            )
            .is_ok()
        );

        // Allowed for date_shift and fake without explicit `consistent` flag.
        assert!(
            validate_transform_params(
                ColumnAction::DateShift,
                &TransformParams {
                    max_days: Some(30),
                    consistent_with: Some("patient_id".to_owned()),
                    ..Default::default()
                },
                None,
                None,
                "column `public.t.c`",
            )
            .is_ok()
        );
        assert!(
            validate_transform_params(
                ColumnAction::Fake,
                &TransformParams {
                    kind: Some(FakeKind::FullName),
                    consistent_with: Some("patient_id".to_owned()),
                    ..Default::default()
                },
                None,
                None,
                "column `public.t.c`",
            )
            .is_ok()
        );

        // Rejected when consistent is false/omitted for toggleable actions.
        let err = validate_transform_params(
            ColumnAction::Noise,
            &TransformParams {
                noise_mode: Some(NoiseMode::Additive),
                scale: Some(FiniteF64::new(1.0).unwrap()),
                consistent: Some(false),
                consistent_with: Some("account_id".to_owned()),
                ..Default::default()
            },
            None,
            None,
            "column `public.t.c`",
        )
        .expect_err("consistent_with must require consistent: true for noise");
        assert!(err.to_string().contains("consistent"));

        // Rejected for blank reference column name.
        let err = validate_transform_params(
            ColumnAction::DateShift,
            &TransformParams {
                consistent_with: Some("   ".to_owned()),
                ..Default::default()
            },
            None,
            None,
            "column `public.t.c`",
        )
        .expect_err("blank consistent_with must be rejected");
        assert!(err.to_string().contains("consistent_with"));

        // Rejected for disallowed actions (e.g., redact).
        let err = validate_transform_params(
            ColumnAction::Redact,
            &TransformParams {
                consistent_with: Some("account_id".to_owned()),
                ..Default::default()
            },
            None,
            None,
            "column `public.t.c`",
        )
        .expect_err("consistent_with must be rejected for redact");
        assert!(err.to_string().contains("consistent_with"));
    }

    #[test]
    fn validate_notification_webhook_url_enforces_scheme_and_trimming() {
        assert_eq!(
            validate_notification_webhook_url("  https://hooks.example.com/alerts  ")
                .expect("trimmed https URL must succeed"),
            "https://hooks.example.com/alerts"
        );
        assert_eq!(
            validate_notification_webhook_url_with_options("  http://127.0.0.1:8080/hook  ", true)
                .expect("http URL must succeed when allow_http_for_tests is true"),
            "http://127.0.0.1:8080/hook"
        );

        let err = validate_notification_webhook_url("http://hooks.example.com/alerts")
            .expect_err("http URL must be rejected in production");
        assert!(err.to_string().contains("must use the https:// scheme"));

        let err = validate_notification_webhook_url_with_options(
            "http://hooks.example.com/alerts",
            false,
        )
        .expect_err("http URL must be rejected when allow_http_for_tests is false");
        assert!(err.to_string().contains("must use the https:// scheme"));

        let err =
            validate_notification_webhook_url_with_options("ftp://hooks.example.com/alerts", true)
                .expect_err("non-http/https scheme must still be rejected in tests");
        assert!(err.to_string().contains("must use the https:// scheme"));
    }

    #[test]
    fn validate_notification_webhook_url_rejects_all_invalid_inputs() {
        for allow_http in [false, true] {
            let err = validate_notification_webhook_url_with_options("   ", allow_http)
                .expect_err("empty URL must be rejected");
            assert!(err.to_string().contains("must be non-empty"));

            let prefix = "https://hooks.example.com/";
            let exact = format!(
                "{prefix}{}",
                "a".repeat(MAX_NOTIFICATION_URL_LEN - prefix.len())
            );
            assert_eq!(
                validate_notification_webhook_url_with_options(&exact, allow_http)
                    .expect("URL at MAX_NOTIFICATION_URL_LEN must succeed"),
                exact
            );
            let too_long = format!("{exact}b");
            let err = validate_notification_webhook_url_with_options(&too_long, allow_http)
                .expect_err("overlong URL must be rejected");
            assert!(err.to_string().contains("must be at most"));

            let err = validate_notification_webhook_url_with_options(
                "https://hooks.example.com/a\nb",
                allow_http,
            )
            .expect_err("control characters must be rejected");
            assert!(err.to_string().contains("control characters"));

            let err = validate_notification_webhook_url_with_options("not-a-valid-url", allow_http)
                .expect_err("unparseable URL must be rejected");
            assert!(err.to_string().contains("must be a valid https:// URL"));

            for cred_url in [
                "https://user@hooks.example.com/hook",
                "https://user:pass@hooks.example.com/hook",
                "https://:pass@hooks.example.com/hook",
            ] {
                let err = validate_notification_webhook_url_with_options(cred_url, allow_http)
                    .expect_err("embedded credentials must be rejected");
                assert!(err.to_string().contains("must not embed credentials"));
            }

            for hostless_url in ["https://", "https://:443/path"] {
                let err = validate_notification_webhook_url_with_options(hostless_url, allow_http)
                    .expect_err("hostless URL must be rejected");
                assert!(matches!(err, ServerError::Validation(_)));
            }
        }
    }

    #[test]
    fn validate_custom_transform_preset_rejects_consistent_with() {
        use crate::models::TransformParams;
        use unbak_policy::FakeKind;

        let err = validate_custom_transform_preset(
            "Clinical DOB Shift",
            "60-day shift",
            ColumnAction::DateShift,
            None,
            Some(&TransformParams {
                max_days: Some(60),
                consistent_with: Some("account_id".to_owned()),
                ..Default::default()
            }),
        )
        .expect_err("workspace preset must reject consistent_with");
        assert!(
            err.to_string().contains("consistent_with") && err.to_string().contains("table-scoped"),
            "unexpected error: {err}"
        );

        let err = validate_custom_transform_preset(
            "Consistent Fake Name",
            "",
            ColumnAction::Fake,
            None,
            Some(&TransformParams {
                kind: Some(FakeKind::FullName),
                consistent_with: Some("patient_id".to_owned()),
                ..Default::default()
            }),
        )
        .expect_err("workspace preset must reject consistent_with on fake");
        assert!(err.to_string().contains("consistent_with"));

        // Table-agnostic preset params still validate cleanly.
        assert!(
            validate_custom_transform_preset(
                "Clinical DOB Shift",
                "60-day shift",
                ColumnAction::DateShift,
                None,
                Some(&TransformParams {
                    max_days: Some(60),
                    ..Default::default()
                }),
            )
            .is_ok()
        );
    }

    #[test]
    fn validate_custom_transform_preset_requires_key_name() {
        for action in [
            ColumnAction::CharacterSubstitution,
            ColumnAction::IntegerKey,
        ] {
            for key_name in [None, Some(""), Some("   ")] {
                let err =
                    validate_custom_transform_preset("Keyed Preset", "", action, key_name, None)
                        .expect_err("top-level keyed preset without key_name must fail");
                assert!(
                    err.to_string().contains("requires a non-empty `key_name`"),
                    "unexpected error for {action:?} / {key_name:?}: {err}"
                );
            }
            assert!(
                validate_custom_transform_preset(
                    "Keyed Preset",
                    "",
                    action,
                    Some("tenant-key"),
                    None,
                )
                .is_ok()
            );
        }
    }

    #[test]
    fn apply_preset_params_strips_legacy_consistent_with_and_preserves_target_when_compatible() {
        use crate::models::TransformParams;
        use unbak_policy::{FiniteF64, NoiseMode};

        // Never copies legacy consistent_with from preset onto a target without one.
        let legacy_preset = TransformParams {
            max_days: Some(60),
            consistent_with: Some("account_id".to_owned()),
            ..Default::default()
        };
        let applied = apply_preset_params_preserving_consistent_with(
            ColumnAction::DateShift,
            Some(&legacy_preset),
            None,
        );
        assert_eq!(
            applied,
            Some(TransformParams {
                max_days: Some(60),
                consistent_with: None,
                ..Default::default()
            })
        );

        // Preserves target column's consistent_with when new action supports it.
        let target_existing = TransformParams {
            max_days: Some(30),
            consistent_with: Some("member_id".to_owned()),
            ..Default::default()
        };
        let applied_preserved = apply_preset_params_preserving_consistent_with(
            ColumnAction::DateShift,
            Some(&legacy_preset),
            Some(&target_existing),
        );
        assert_eq!(
            applied_preserved,
            Some(TransformParams {
                max_days: Some(60),
                consistent_with: Some("member_id".to_owned()),
                ..Default::default()
            })
        );

        // Preserves target consistent_with on toggleable action only when consistent == true.
        let noise_consistent = TransformParams {
            noise_mode: Some(NoiseMode::Additive),
            scale: Some(FiniteF64::new(5.0).unwrap()),
            consistent: Some(true),
            ..Default::default()
        };
        let applied_noise_consistent = apply_preset_params_preserving_consistent_with(
            ColumnAction::Noise,
            Some(&noise_consistent),
            Some(&target_existing),
        );
        assert_eq!(
            applied_noise_consistent
                .as_ref()
                .and_then(|p| p.consistent_with.as_deref()),
            Some("member_id")
        );

        let noise_non_consistent = TransformParams {
            noise_mode: Some(NoiseMode::Additive),
            scale: Some(FiniteF64::new(5.0).unwrap()),
            consistent: Some(false),
            ..Default::default()
        };
        let applied_noise_non_consistent = apply_preset_params_preserving_consistent_with(
            ColumnAction::Noise,
            Some(&noise_non_consistent),
            Some(&target_existing),
        );
        assert_eq!(
            applied_noise_non_consistent
                .as_ref()
                .and_then(|p| p.consistent_with.as_deref()),
            None
        );

        // Drops target consistent_with when switching to an unsupported action (e.g. redact).
        let redact_preset = TransformParams {
            keep_last: Some(4),
            ..Default::default()
        };
        let applied_redact = apply_preset_params_preserving_consistent_with(
            ColumnAction::Redact,
            Some(&redact_preset),
            Some(&target_existing),
        );
        assert_eq!(applied_redact, Some(redact_preset));
    }

    #[test]
    fn validates_policy_level_virtual_foreign_keys_without_subsetting() {
        let valid = PolicyDefinition {
            subsetting: None,
            virtual_foreign_keys: vec![crate::models::PolicyVirtualForeignKey {
                name: "vfk_claims_patient".to_owned(),
                child_schema: "dbo".to_owned(),
                child_table: "claims".to_owned(),
                child_columns: vec!["patient_id".to_owned()],
                parent_schema: "dbo".to_owned(),
                parent_table: "patients".to_owned(),
                parent_columns: vec!["patient_id".to_owned()],
            }],
            tables: vec![
                PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "patients".to_owned(),
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
                PolicyTableRule {
                    schema_name: "dbo".to_owned(),
                    table_name: "claims".to_owned(),
                    mode: crate::models::TableMode::DeIdentify,
                    incremental: None,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "patient_id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::PhiDirect),
                        action: ColumnAction::Tokenize,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    where_filter: None,
                },
            ],
        };
        validate_policy_definition(PolicyEnvironment::LowerEnv, &valid)
            .expect("valid policy-level virtual FK should pass validation");

        let mismatched_arity = PolicyDefinition {
            virtual_foreign_keys: vec![crate::models::PolicyVirtualForeignKey {
                name: "vfk_bad_arity".to_owned(),
                child_schema: "dbo".to_owned(),
                child_table: "claims".to_owned(),
                child_columns: vec!["tenant_id".to_owned(), "patient_id".to_owned()],
                parent_schema: "dbo".to_owned(),
                parent_table: "patients".to_owned(),
                parent_columns: vec!["patient_id".to_owned()],
            }],
            ..valid
        };
        let err = validate_policy_definition(PolicyEnvironment::LowerEnv, &mismatched_arity)
            .expect_err("mismatched virtual FK column arity must fail validation");
        assert!(err.to_string().contains("equal length"));
    }

    #[test]
    fn validate_categorical_partition_params_and_preset_stripping() {
        let valid = TransformParams {
            max_categories: Some(128),
            partition_by: Some(vec!["department".to_owned(), "age_band".to_owned()]),
            max_partitions: Some(512),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::Categorical,
                &valid,
                None,
                None,
                "column `diagnosis_code`"
            )
            .is_ok()
        );

        // Out-of-range max_partitions rejected.
        for bad_cap in [0usize, 10_001] {
            let bad = TransformParams {
                max_partitions: Some(bad_cap),
                ..Default::default()
            };
            assert!(
                validate_transform_params(
                    ColumnAction::Categorical,
                    &bad,
                    None,
                    None,
                    "column `diagnosis_code`"
                )
                .is_err()
            );
        }

        // Duplicate or empty partition_by entries rejected.
        let dup = TransformParams {
            partition_by: Some(vec!["department".to_owned(), "department".to_owned()]),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::Categorical,
                &dup,
                None,
                None,
                "column `diagnosis_code`"
            )
            .is_err()
        );
        let empty = TransformParams {
            partition_by: Some(vec!["   ".to_owned()]),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::Categorical,
                &empty,
                None,
                None,
                "column `diagnosis_code`"
            )
            .is_err()
        );

        // Non-categorical actions reject partition_by and max_partitions.
        assert!(
            validate_transform_params(ColumnAction::Noise, &valid, None, None, "column `amount`")
                .is_err()
        );

        // Workspace custom presets reject partition_by.
        assert!(
            validate_custom_transform_preset(
                "Partitioned Diag",
                "desc",
                ColumnAction::Categorical,
                None,
                Some(&valid),
            )
            .is_err()
        );

        // Stripping removes partition_by while keeping max_categories and max_partitions.
        let stripped = strip_consistent_with_from_params(Some(&valid)).expect("non-empty");
        assert_eq!(stripped.partition_by, None);
        assert_eq!(stripped.max_categories, Some(128));
        assert_eq!(stripped.max_partitions, Some(512));

        // Applying a categorical preset preserves the active column's partition_by binding.
        let preset_params = TransformParams {
            max_categories: Some(256),
            max_partitions: Some(1024),
            partition_by: Some(vec!["legacy_col".to_owned()]),
            ..Default::default()
        };
        let existing_col = TransformParams {
            partition_by: Some(vec!["department".to_owned()]),
            ..Default::default()
        };
        let applied = apply_preset_params_preserving_consistent_with(
            ColumnAction::Categorical,
            Some(&preset_params),
            Some(&existing_col),
        )
        .expect("applied");
        assert_eq!(applied.max_categories, Some(256));
        assert_eq!(applied.max_partitions, Some(1024));
        assert_eq!(applied.partition_by, Some(vec!["department".to_owned()]));
    }

    #[test]
    fn find_store_template_cycle_excludes_blocked_downstream_nodes() {
        // Cycle: a -> b -> a; downstream c -> a (blocked by cycle, not part of cycle).
        let mut deps_by_col: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        deps_by_col.insert("a".to_owned(), BTreeSet::from(["b".to_owned()]));
        deps_by_col.insert("b".to_owned(), BTreeSet::from(["a".to_owned()]));
        deps_by_col.insert("c".to_owned(), BTreeSet::from(["a".to_owned()]));
        let in_degree = BTreeMap::from([("a", 1_usize), ("b", 1_usize), ("c", 1_usize)]);

        let cycle = find_store_template_cycle(&deps_by_col, &in_degree);
        assert_eq!(cycle, vec!["a", "b", "a"]);
    }

    #[test]
    fn sanitize_run_log_message_redacts_pii_and_sql_literals_while_preserving_diagnostics_structure()
     {
        let raw = "stage=transform partition=3 run=550e8400-e29b-41d4-a716-446655440000 ts=2026-12-28T03:00:00Z col=dbo.Patients.DateOfBirth err=invalid literal '1984-13-42' unicode=N'Jane Doe' email=jane.doe@example.org id=123-45-6789 phone=(415) 555-0192 card=4111-1111-1111-1111 auth=Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig uri=postgres://svc:hunter2@db.example:5432/prod";

        let redacted = sanitize_run_log_message(raw);
        let (pair_redacted, diagnostic) = sanitize_run_log_message_pair(raw, true);
        assert_eq!(pair_redacted, redacted);
        let diagnostic = diagnostic.expect("diagnostic message captured");

        // Structural metadata is preserved in both tiers.
        for structural in [
            "stage=transform",
            "partition=3",
            "550e8400-e29b-41d4-a716-446655440000",
            "2026-12-28T03:00:00Z",
            "dbo.Patients.DateOfBirth",
        ] {
            assert!(redacted.contains(structural));
            assert!(diagnostic.contains(structural));
        }

        // Default redacted tier replaces quoted SQL literals, email, SSN, phone, and card numbers.
        assert!(!redacted.contains("1984-13-42"));
        assert!(!redacted.contains("Jane Doe"));
        assert!(!redacted.contains("jane.doe@example.org"));
        assert!(!redacted.contains("123-45-6789"));
        assert!(!redacted.contains("555-0192"));
        assert!(!redacted.contains("4111-1111-1111-1111"));
        assert!(redacted.contains("invalid literal <redacted>"));
        assert!(redacted.contains("unicode=<redacted>"));

        // Diagnostic tier retains data values for troubleshooting.
        assert!(diagnostic.contains("'1984-13-42'"));
        assert!(diagnostic.contains("jane.doe@example.org"));
        assert!(diagnostic.contains("123-45-6789"));
        assert!(diagnostic.contains("555-0192"));

        // Credentials remain scrubbed in BOTH redacted and diagnostic tiers.
        for scrubbed in ["eyJhbGciOiJIUzI1NiJ9", "hunter2"] {
            assert!(!redacted.contains(scrubbed));
            assert!(!diagnostic.contains(scrubbed));
        }
    }

    #[test]
    fn sanitize_diagnostic_reason_strips_controls_and_credentials() {
        let cleaned = sanitize_diagnostic_reason(Some(
            "  Investigate\n\tINC-4821 with Bearer eyJhbGciOiJIUzI1NiJ9.abc.def  ",
        ))
        .expect("non-empty reason");
        assert!(cleaned.contains("Investigate"));
        assert!(cleaned.contains("INC-4821"));
        assert!(!cleaned.contains('\n'));
        assert!(!cleaned.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert_eq!(sanitize_diagnostic_reason(Some("   \n\t  ")), None);
        assert_eq!(sanitize_diagnostic_reason(None), None);
    }

    #[test]
    fn sanitize_run_log_message_pair_matches_individual_sanitizers_across_inputs() {
        let oversized_clean = "stage=extract rows=42000 ".repeat(60);
        let oversized_unicode = "é🎉partition=7 ".repeat(100);
        let oversized_mixed = format!(
            "{} email=alice@example.org card=4111-1111-1111-1111 uri=postgres://u:pw@db.local:5432/app {}",
            "prefix_token ".repeat(80),
            "suffix_val ".repeat(40),
        );
        let oversized_sql_truncation = format!(
            "err=bad literal '{}' {}",
            "x".repeat(MAX_RUN_LOG_MESSAGE_CHARS + 50),
            "tail"
        );

        let cases: &[&str] = &[
            "",
            "   \r\n\t  ",
            "diag b=12 i=199",
            "stage=transform partition=3 rows=128000 elapsed_ms=42",
            "https://example.invalid/v1/status#ok",
            "https://example.invalid/v1/status?#frag",
            "can't parse column don't fail",
            "  \x00\x1b[31m  line1\r\n\tline2  \x07 ",
            "\u{00A0}unicode\u{00A0}middle\u{00A0}",
            "stage=transform partition=3 run=550e8400-e29b-41d4-a716-446655440000 ts=2026-12-28T03:00:00Z col=dbo.Patients.DateOfBirth err=invalid literal '1984-13-42' unicode=N'Jane Doe' email=jane.doe@example.org id=123-45-6789 phone=(415) 555-0192 card=4111-1111-1111-1111 auth=Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig uri=postgres://svc:hunter2@db.example:5432/prod",
            r#"config password=pw_1 api-key: "k_2" 'sas-token'="s_3" sig=abc x-amz-signature=def x-amz-credential=ghi"#,
            "tok=UNBAK_TOK_ABC123 pqc=Unbak_Pqt_xyz.sig Basic: dXNlcjpwYXNz BEARER=jwt_val",
            "escaped 'it''s \\'quoted\\'' and phone +1 415 555 0199 or 415.555.0199 and ssn 987-65-4321",
            "non-card 123456789012345678901 and luhn-card 4242424242424242 and 4x4 1111-2222-3333-4444",
            &oversized_clean,
            &oversized_unicode,
            &oversized_mixed,
            &oversized_sql_truncation,
        ];

        for raw in cases {
            let expected_redacted = sanitize_run_log_message(raw);
            let scrubbed = scrub_credentials(raw);
            let expected_diag =
                truncate_error_detail(&scrubbed, MAX_RUN_LOG_MESSAGE_CHARS).into_owned();

            let (pair_redacted, pair_diag) = sanitize_run_log_message_pair(raw, true);
            assert_eq!(
                pair_redacted, expected_redacted,
                "redacted mismatch for `{raw}`"
            );
            assert_eq!(
                pair_diag.as_deref(),
                Some(expected_diag.as_str()),
                "diagnostic mismatch for `{raw}`"
            );

            let (pair_redacted_only, pair_diag_none) = sanitize_run_log_message_pair(raw, false);
            assert_eq!(
                pair_redacted_only, expected_redacted,
                "redacted-only mismatch for `{raw}`"
            );
            assert_eq!(pair_diag_none, None);
        }
    }

    #[test]
    fn clean_log_messages_borrow_across_all_cow_sanitization_passes() {
        let clean_inputs = [
            "diag b=0 i=42",
            "stage=decode partition=12 rows=50000 bytes=1048576 elapsed_ms=18",
            "https://storage.example.invalid/container/path#section",
            "worker-01 can't retry partition 550e8400-e29b-41d4-a716-446655440000 at 2026-12-30T12:00:00Z",
            "  trimmed cleanly without interior control chars  ",
            "unicode status: café naïve résumé",
        ];

        for raw in clean_inputs {
            let p1 = strip_control_chars(raw);
            assert!(
                matches!(p1, Cow::Borrowed(_)),
                "strip_control_chars allocated for `{raw}`"
            );
            let p2 = scrub_uri_credentials(&p1);
            assert!(
                matches!(p2, Cow::Borrowed(_)),
                "scrub_uri_credentials allocated for `{raw}`"
            );
            let p3 = scrub_unbak_tokens(&p2);
            assert!(
                matches!(p3, Cow::Borrowed(_)),
                "scrub_unbak_tokens allocated for `{raw}`"
            );
            let p4 = scrub_auth_schemes(&p3);
            assert!(
                matches!(p4, Cow::Borrowed(_)),
                "scrub_auth_schemes allocated for `{raw}`"
            );
            let p5 = scrub_credential_kv_pairs(&p4);
            assert!(
                matches!(p5, Cow::Borrowed(_)),
                "scrub_credential_kv_pairs allocated for `{raw}`"
            );
            let p6 = scrub_quoted_sql_literals(&p5);
            assert!(
                matches!(p6, Cow::Borrowed(_)),
                "scrub_quoted_sql_literals allocated for `{raw}`"
            );
            let p7 = scrub_emails(&p6);
            assert!(
                matches!(p7, Cow::Borrowed(_)),
                "scrub_emails allocated for `{raw}`"
            );
            let p8 = scrub_ssns(&p7);
            assert!(
                matches!(p8, Cow::Borrowed(_)),
                "scrub_ssns allocated for `{raw}`"
            );
            let p9 = scrub_card_numbers(&p8);
            assert!(
                matches!(p9, Cow::Borrowed(_)),
                "scrub_card_numbers allocated for `{raw}`"
            );
            let p10 = scrub_phone_numbers(&p9);
            assert!(
                matches!(p10, Cow::Borrowed(_)),
                "scrub_phone_numbers allocated for `{raw}`"
            );
            let p11 = truncate_error_detail(&p10, MAX_RUN_LOG_MESSAGE_CHARS);
            assert!(
                matches!(p11, Cow::Borrowed(_)),
                "truncate_error_detail allocated for `{raw}`"
            );

            // End-to-end internal pipeline also stays borrowed.
            let cred = scrub_credentials(raw);
            assert!(
                matches!(cred, Cow::Borrowed(_)),
                "scrub_credentials allocated for `{raw}`"
            );
            let full = scrub_pii_and_sql(cred);
            assert!(
                matches!(full, Cow::Borrowed(_)),
                "scrub_pii_and_sql allocated for `{raw}`"
            );
        }
    }

    #[test]
    fn validate_table_template_dag_unifies_template_and_algebraic_sibling_checks() {
        use ClassificationLabel::{PhiDirect, Public};
        use ColumnAction::{Algebraic, Drop, Keep, Template};
        use PolicyEnvironment::{LowerEnv, ProdAnalytics};
        let info = BTreeMap::from([
            ("safe", (Some(Public), Keep)),
            ("dropped", (None, Drop)),
            ("direct", (Some(PhiDirect), Keep)),
            ("target", (None, Keep)),
            ("peer", (None, Keep)),
        ]);
        let run = |act, key: &str, raw: &str, ov: bool, env, peer: Option<&str>| {
            let p = |s: &str| serde_json::json!({ key: s });
            let mut cols = vec![
                serde_json::json!({"column": "safe", "action": "keep"}),
                serde_json::json!({"column": "dropped", "action": "drop"}),
                serde_json::json!({"column": "target", "action": if ov { Keep } else { act }, "transform_params": (!ov).then(|| p(raw))}),
            ];
            cols.extend(peer.map(|pr| serde_json::json!({"column": "peer", "action": act, "transform_params": p(pr)})));
            let rows: Vec<_> = ov.then(|| serde_json::json!({"when": "safe = 1", "column_overrides": {"target": {"action": act, "transform_params": p(raw)}}})).into_iter().collect();
            let tbl: PolicyTableRule = serde_json::from_value(serde_json::json!({"schema_name": "dbo", "table_name": "items", "mode": "de_identify", "columns": cols, "rows": rows})).expect("table");
            validate_table_template_dag(&tbl, "dbo.items", &info, env)
        };
        let r = |is_t, c: &str| {
            if is_t {
                format!("{{{{ {c} }}}}")
            } else {
                format!("{c} + 1")
            }
        };
        for (act, key, is_t) in [
            (Template, "template", true),
            (Algebraic, "expression", false),
        ] {
            for (ov, d) in [
                (false, "column `dbo.items.target`"),
                (true, "row rule override `dbo.items.target`"),
            ] {
                assert!(run(act, key, &r(is_t, "safe"), ov, LowerEnv, None).is_ok());
                assert!(run(act, key, &r(is_t, "direct"), ov, ProdAnalytics, None).is_ok());
                for (raw, peer, want) in [
                    (if is_t { "{{ bad".into() } else { "1 +".into() }, None, format!("{d} {}", if is_t { "invalid template:" } else { "invalid algebraic expression:" })),
                    (r(is_t, "target"), None, format!("{d} cannot reference itself (`{}`)", if is_t { "{{ target }}" } else { "target" })),
                    (r(is_t, "missing"), None, format!("{d} references unknown or unlisted sibling column `missing`")),
                    (r(is_t, "dropped"), None, format!("{d} cannot reference dropped sibling column `dropped`")),
                    (r(is_t, "direct"), None, format!("{d} cannot reference sibling column `direct` (phi.direct) with unsafe lower-env action `keep`")),
                    (r(is_t, "peer"), Some(r(is_t, "target")), "table `dbo.items` has a cyclic template column dependency involving: peer -> target -> peer".into()),
                    (if is_t { "{{ z }}-{{ a }}".into() } else { "z + a".into() }, None, format!("{d} references unknown or unlisted sibling column `{}`", if is_t { "a" } else { "z" })),
                ] {
                    let msg = run(act, key, &raw, ov, LowerEnv, peer.as_deref()).expect_err(&want).to_string();
                    assert!(msg.contains(&want), "expected `{want}` in `{msg}`");
                }
            }
        }
    }

    #[test]
    fn validate_policy_definition_validates_where_filter_mode_and_syntax() {
        let make_def =
            |mode: crate::models::TableMode, where_filter: Option<&str>| PolicyDefinition {
                tables: vec![PolicyTableRule {
                    schema_name: "public".to_owned(),
                    table_name: "patients".to_owned(),
                    mode,
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "id".to_owned(),
                        output_name: None,
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                        transform_params: None,
                        preset_id: None,
                        comment: None,
                        fk_override: false,
                        locked_for_children: false,
                    }],
                    rows: Vec::new(),
                    incremental: if mode == crate::models::TableMode::Incremental {
                        Some(crate::models::PolicyIncrementalConfig {
                            replication_method:
                                crate::models::IncrementalReplicationMethod::Watermark,
                            watermark_column: "updated_at".to_owned(),
                            write_strategy: crate::models::IncrementalWriteStrategy::Upsert,
                            delete_mode: crate::models::WalDeleteMode::default(),
                            lookback_seconds: None,
                        })
                    } else {
                        None
                    },
                    where_filter: where_filter.map(str::to_owned),
                }],
                subsetting: None,
                virtual_foreign_keys: Vec::new(),
            };

        // Valid where_filter on de_identify and incremental passes.
        validate_policy_definition(
            PolicyEnvironment::LowerEnv,
            &make_def(
                crate::models::TableMode::DeIdentify,
                Some("created_at >= '2024-01-01' AND status != 'archived'"),
            ),
        )
        .expect("valid where_filter on de_identify must pass");

        validate_policy_definition(
            PolicyEnvironment::LowerEnv,
            &make_def(
                crate::models::TableMode::Incremental,
                Some("region IN ('us-east', 'us-west') AND deleted_at IS NULL"),
            ),
        )
        .expect("valid where_filter on incremental must pass");

        // Rejected on truncate and preserve_destination.
        for (mode, label) in [
            (crate::models::TableMode::Truncate, "truncate"),
            (
                crate::models::TableMode::PreserveDestination,
                "preserve_destination",
            ),
        ] {
            let err = validate_policy_definition(
                PolicyEnvironment::LowerEnv,
                &make_def(mode, Some("status = 'active'")),
            )
            .expect_err("where_filter on non-row-emitting mode must fail")
            .to_string();
            assert!(
                err.contains("cannot set `where_filter`") && err.contains(label),
                "unexpected error: {err}"
            );
        }

        // Rejected on invalid SQL / disallowed constructs (subquery / injection).
        let err = validate_policy_definition(
            PolicyEnvironment::LowerEnv,
            &make_def(
                crate::models::TableMode::DeIdentify,
                Some("id IN (SELECT id FROM other_table)"),
            ),
        )
        .expect_err("subquery in where_filter must fail")
        .to_string();
        assert!(err.contains("invalid `where_filter`"), "{err}");
    }

    #[test]
    fn validate_policy_definition_validates_output_name_identifiers_and_uniqueness() {
        let make_col =
            |column: &str, action: ColumnAction, output_name: Option<&str>| PolicyColumnRule {
                column: column.to_owned(),
                output_name: output_name.map(str::to_owned),
                classification: Some(ClassificationLabel::Public),
                action,
                entity_type: None,
                key_name: None,
                transform_params: None,
                preset_id: None,
                comment: None,
                fk_override: false,
                locked_for_children: false,
            };
        let make_def = |columns: Vec<PolicyColumnRule>| PolicyDefinition {
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "Patients".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                entity_type: None,
                entity_key_column: None,
                columns,
                rows: Vec::new(),
                incremental: None,
                where_filter: None,
            }],
            subsetting: None,
            virtual_foreign_keys: Vec::new(),
        };

        assert_eq!(
            normalize_policy_column_output_name("PatID", Some("  patient_id  ")),
            Some("patient_id".to_owned())
        );
        assert_eq!(
            normalize_policy_column_output_name("PatID", Some("PatID")),
            None
        );
        assert_eq!(
            normalize_policy_column_output_name("PatID", Some("   ")),
            None
        );

        // Valid aliases pass validation.
        let valid = make_def(vec![
            make_col("PatID", ColumnAction::Keep, Some("patient_id")),
            make_col("PatMRN", ColumnAction::Keep, Some("patient_mrn")),
        ]);
        validate_policy_definition(PolicyEnvironment::LowerEnv, &valid)
            .expect("valid aliases must pass");

        // Blank output_name rejected.
        let blank = make_def(vec![make_col("PatID", ColumnAction::Keep, Some("   "))]);
        let err = validate_policy_definition(PolicyEnvironment::LowerEnv, &blank)
            .expect_err("blank output_name must fail")
            .to_string();
        assert!(err.contains("output_name must not be blank"), "{err}");

        // Invalid identifier rejected.
        for invalid in ["1patient", "patient-id", "patient id"] {
            let bad = make_def(vec![make_col("PatID", ColumnAction::Keep, Some(invalid))]);
            let err = validate_policy_definition(PolicyEnvironment::LowerEnv, &bad)
                .expect_err("invalid identifier must fail")
                .to_string();
            assert!(err.contains("must be a valid identifier"), "{err}");
        }

        // Reserved `_unbak_` prefix rejected (case-insensitively).
        for reserved in ["_unbak_run_id", "_unbak_extracted_at", "_UNBAK_custom"] {
            let bad = make_def(vec![make_col("PatID", ColumnAction::Keep, Some(reserved))]);
            let err = validate_policy_definition(PolicyEnvironment::LowerEnv, &bad)
                .expect_err("reserved _unbak_ prefix must fail")
                .to_string();
            assert!(err.contains("reserved `_unbak_`"), "{err}");
        }

        // Duplicate aliased output names rejected (including case-insensitive collisions).
        let dup_alias = make_def(vec![
            make_col("PatID", ColumnAction::Keep, Some("PatientID")),
            make_col("PatMRN", ColumnAction::Keep, Some("patientid")),
        ]);
        let err = validate_policy_definition(PolicyEnvironment::LowerEnv, &dup_alias)
            .expect_err("case-insensitive duplicate output_name must fail")
            .to_string();
        assert!(
            err.contains("duplicate output column name `patientid`"),
            "{err}"
        );

        // Alias colliding case-insensitively with an unrenamed column's source name rejected.
        let collide = make_def(vec![
            make_col("PatID", ColumnAction::Keep, None),
            make_col("PatMRN", ColumnAction::Keep, Some("patid")),
        ]);
        let err = validate_policy_definition(PolicyEnvironment::LowerEnv, &collide)
            .expect_err("case-insensitive collision with unrenamed column must fail")
            .to_string();
        assert!(
            err.contains("duplicate output column name `patid`"),
            "{err}"
        );

        // Dropped column skips output_name validation (consistent with PolicyCompiler) and its
        // source name can be reused by another column's output_name.
        let mut reuse_dropped = make_def(vec![
            make_col("PatID", ColumnAction::Keep, Some("  LegacyID  ")),
            make_col("LegacyID", ColumnAction::Drop, Some("   ")),
            make_col("Status", ColumnAction::Keep, Some("Status")),
        ]);
        validate_policy_definition(PolicyEnvironment::LowerEnv, &reuse_dropped)
            .expect("reusing dropped column name and skipping Drop output_name must pass");
        normalize_policy_definition_output_names(&mut reuse_dropped);
        assert_eq!(
            reuse_dropped.tables[0].columns[0].output_name.as_deref(),
            Some("LegacyID")
        );
        assert_eq!(reuse_dropped.tables[0].columns[1].output_name, None);
        assert_eq!(reuse_dropped.tables[0].columns[2].output_name, None);
    }

    fn build_composite_leaf_case(
        kind: &str,
        action: ColumnAction,
        key_name: Option<String>,
        transform_params: Option<Box<TransformParams>>,
    ) -> (ColumnAction, TransformParams, &'static str) {
        match kind {
            "path_rules" => (
                ColumnAction::JsonMask,
                TransformParams {
                    path_rules: Some(vec![crate::models::PathRuleParam {
                        path: "$.field".to_owned(),
                        action,
                        key_name,
                        transform_params,
                    }]),
                    on_parse_error: Some(unbak_policy::ParseErrorFallback::Null),
                    ..TransformParams::default()
                },
                "column `dbo.items.payload` path_rules[0]",
            ),
            "regex_rules" => (
                ColumnAction::RegexMask,
                TransformParams {
                    regex_rules: Some(vec![crate::models::RegexRuleParam {
                        pattern: "val:([A-Z]+)".to_owned(),
                        groups: vec![crate::models::RegexCaptureGroupParam {
                            action,
                            key_name,
                            transform_params,
                        }],
                    }]),
                    on_no_match: Some(unbak_policy::NoMatchFallback::Null),
                    ..TransformParams::default()
                },
                "column `dbo.items.payload` regex_rules[0].groups[0]",
            ),
            "csv_index" => (
                ColumnAction::CsvMask,
                TransformParams {
                    index_rules: Some(vec![crate::models::CsvIndexRuleParam {
                        index: 0,
                        action,
                        key_name,
                        transform_params,
                    }]),
                    default_rule: Some(Box::new(crate::models::CsvDefaultRuleParam {
                        action: ColumnAction::Null,
                        key_name: None,
                        transform_params: None,
                    })),
                    on_parse_error: Some(unbak_policy::ParseErrorFallback::Null),
                    ..TransformParams::default()
                },
                "column `dbo.items.payload` index_rules[0]",
            ),
            "csv_default" => (
                ColumnAction::CsvMask,
                TransformParams {
                    default_rule: Some(Box::new(crate::models::CsvDefaultRuleParam {
                        action,
                        key_name,
                        transform_params,
                    })),
                    on_parse_error: Some(unbak_policy::ParseErrorFallback::Null),
                    ..TransformParams::default()
                },
                "column `dbo.items.payload` default_rule",
            ),
            other => panic!("unexpected composite leaf kind: {other}"),
        }
    }

    #[test]
    fn validate_composite_leaf_rule_enforces_key_name_checks_across_all_paths() {
        let oversized_key = "k".repeat(MAX_TRANSFORM_PRESET_KEY_NAME_LEN + 1);
        for kind in ["path_rules", "regex_rules", "csv_index", "csv_default"] {
            let (outer, unsupported_params, expected_sub_desc) =
                build_composite_leaf_case(kind, ColumnAction::Redact, Some("k1".to_owned()), None);
            let err = validate_transform_params(
                outer,
                &unsupported_params,
                Some(PolicyEnvironment::ProdAnalytics),
                None,
                "column `dbo.items.payload`",
            )
            .expect_err("unsupported key_name must fail");
            let msg = err.to_string();
            assert!(
                msg.contains(expected_sub_desc) && msg.contains("`key_name`"),
                "kind={kind} unexpected error: {msg}"
            );

            let (outer, long_key_params, expected_sub_desc) = build_composite_leaf_case(
                kind,
                ColumnAction::Tokenize,
                Some(oversized_key.clone()),
                None,
            );
            let err = validate_transform_params(
                outer,
                &long_key_params,
                Some(PolicyEnvironment::ProdAnalytics),
                None,
                "column `dbo.items.payload`",
            )
            .expect_err("oversized key_name must fail");
            let expected = format!(
                "{expected_sub_desc} `key_name` exceeds maximum of {MAX_TRANSFORM_PRESET_KEY_NAME_LEN} bytes"
            );
            assert!(
                err.to_string().contains(&expected),
                "kind={kind} expected `{expected}` in `{err}`"
            );
        }
    }

    #[test]
    fn validate_composite_leaf_rule_enforces_lower_env_guards_and_default_remapping() {
        let cases = [
            (
                "path_rules",
                "lower-env policy forbids `keep` sub-rule in `json_mask` on phi.direct column `dbo.items.payload` path_rules[0]",
            ),
            (
                "regex_rules",
                "lower-env policy forbids `keep` sub-rule in `regex_mask` on phi.direct column `dbo.items.payload` regex_rules[0].groups[0]",
            ),
            (
                "csv_index",
                "lower-env policy forbids `keep` sub-rule in `csv_mask` on phi.direct column `dbo.items.payload` path_rules[0]",
            ),
            (
                "csv_default",
                "lower-env policy forbids `keep` default_rule in `csv_mask` on phi.direct column `dbo.items.payload`",
            ),
        ];

        for (kind, expected_msg) in cases {
            let (outer, params, _) =
                build_composite_leaf_case(kind, ColumnAction::Keep, None, None);
            let err = validate_transform_params(
                outer,
                &params,
                Some(PolicyEnvironment::LowerEnv),
                Some(ClassificationLabel::PhiDirect),
                "column `dbo.items.payload`",
            )
            .expect_err("lower-env keep leaf must fail");
            assert!(
                err.to_string().contains(expected_msg),
                "kind={kind} expected `{expected_msg}` in `{err}`"
            );
        }
    }

    #[test]
    fn validate_composite_leaf_rule_missing_transform_params_behavior_across_all_paths() {
        for kind in ["path_rules", "regex_rules", "csv_index", "csv_default"] {
            let (outer, cat_params, sub_desc) =
                build_composite_leaf_case(kind, ColumnAction::CustomCategorical, None, None);
            let err = validate_transform_params(
                outer,
                &cat_params,
                Some(PolicyEnvironment::ProdAnalytics),
                None,
                "column `dbo.items.payload`",
            )
            .expect_err("missing custom_categorical params must fail");
            let want = format!(
                "{sub_desc} `custom_categorical` requires `transform_params.values` with at least one category value"
            );
            assert!(
                err.to_string().contains(&want),
                "kind={kind} expected `{want}` in `{err}`"
            );

            let (outer, rand_params, sub_desc) =
                build_composite_leaf_case(kind, ColumnAction::RandomNumber, None, None);
            let err = validate_transform_params(
                outer,
                &rand_params,
                Some(PolicyEnvironment::ProdAnalytics),
                None,
                "column `dbo.items.payload`",
            )
            .expect_err("missing random_number params must fail");
            let want = format!(
                "{sub_desc} `random_number` requires `transform_params.min` and `transform_params.max` with min < max"
            );
            assert!(
                err.to_string().contains(&want),
                "kind={kind} expected `{want}` in `{err}`"
            );

            let (outer, far_params, sub_desc) =
                build_composite_leaf_case(kind, ColumnAction::FindAndReplace, None, None);
            let far_result = validate_transform_params(
                outer,
                &far_params,
                Some(PolicyEnvironment::ProdAnalytics),
                None,
                "column `dbo.items.payload`",
            );
            if matches!(kind, "path_rules" | "regex_rules") {
                let err = far_result.expect_err("missing find_and_replace params must fail");
                let want = format!(
                    "{sub_desc} `find_and_replace` requires non-empty `transform_params.find`"
                );
                assert!(
                    err.to_string().contains(&want),
                    "kind={kind} expected `{want}` in `{err}`"
                );
            } else {
                far_result.expect(
                    "CSV leaf paths preserve existing missing find_and_replace params behavior",
                );
            }
        }
    }

    #[test]
    fn validate_transform_params_handles_unique_email_and_email_domain() {
        // Valid UniqueEmail with custom domain
        let ok_unique = TransformParams {
            kind: Some(FakeKind::UniqueEmail),
            email_domain: Some("qa.example.test".to_owned()),
            ..TransformParams::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::Fake,
                &ok_unique,
                None,
                None,
                "column `users.email`"
            )
            .is_ok()
        );

        // Valid Email with custom domain
        let ok_email = TransformParams {
            kind: Some(FakeKind::Email),
            email_domain: Some("QA.Example.Test".to_owned()),
            ..TransformParams::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::Fake,
                &ok_email,
                None,
                None,
                "column `users.email`"
            )
            .is_ok()
        );

        // Reject email_domain on non-fake action
        let bad_action = TransformParams {
            email_domain: Some("qa.example.test".to_owned()),
            ..TransformParams::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::Redact,
                &bad_action,
                None,
                None,
                "column `users.email`"
            )
            .is_err()
        );

        // Reject email_domain on non-email FakeKind
        let bad_kind = TransformParams {
            kind: Some(FakeKind::FirstName),
            email_domain: Some("qa.example.test".to_owned()),
            ..TransformParams::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::Fake,
                &bad_kind,
                None,
                None,
                "column `users.first_name`"
            )
            .is_err()
        );

        // Reject invalid hostname
        let bad_domain = TransformParams {
            kind: Some(FakeKind::UniqueEmail),
            email_domain: Some("not a domain@test".to_owned()),
            ..TransformParams::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::Fake,
                &bad_domain,
                None,
                None,
                "column `users.email`"
            )
            .is_err()
        );

        // Built-in Synthetic Unique Email preset is present
        let presets = builtin_transform_presets();
        let unique_preset = presets
            .iter()
            .find(|p| p.id == BUILTIN_PRESET_FAKE_UNIQUE_EMAIL_ID)
            .expect("Synthetic Unique Email built-in preset");
        assert_eq!(unique_preset.name, "Synthetic Unique Email");
        assert_eq!(unique_preset.action, ColumnAction::Fake);
        assert_eq!(
            unique_preset.transform_params.as_ref().and_then(|p| p.kind),
            Some(FakeKind::UniqueEmail)
        );
        assert!(is_builtin_transform_preset_id(
            BUILTIN_PRESET_FAKE_UNIQUE_EMAIL_ID
        ));
        assert!(is_builtin_transform_preset_name("Synthetic Unique Email"));
    }

    #[test]
    fn array_map_validation_rejects_nested_out_of_scope_and_enforces_lower_env() {
        use crate::models::ArrayElementRuleParam;
        // Valid array_map with character_scramble
        let valid = TransformParams {
            element_rule: Some(Box::new(ArrayElementRuleParam {
                action: ColumnAction::CharacterScramble,
                key_name: None,
                transform_params: Some(Box::new(TransformParams {
                    preserve_case: Some(true),
                    consistent: Some(true),
                    ..Default::default()
                })),
            })),
            preserve_null_elements: Some(true),
            on_element_error: Some(unbak_policy::ParseErrorFallback::Null),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::ArrayMap,
                &valid,
                Some(PolicyEnvironment::LowerEnv),
                Some(ClassificationLabel::PhiDirect),
                "column `public.patients.contact_tags`",
            )
            .is_ok()
        );

        // Nested array_map must be rejected
        let nested = TransformParams {
            element_rule: Some(Box::new(ArrayElementRuleParam {
                action: ColumnAction::ArrayMap,
                key_name: None,
                transform_params: Some(Box::new(valid.clone())),
            })),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::ArrayMap,
                &nested,
                None,
                None,
                "column `public.patients.contact_tags`",
            )
            .is_err()
        );

        // Out-of-scope inner generator (geo) must be rejected
        let out_of_scope = TransformParams {
            element_rule: Some(Box::new(ArrayElementRuleParam {
                action: ColumnAction::Geo,
                key_name: None,
                transform_params: None,
            })),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::ArrayMap,
                &out_of_scope,
                None,
                None,
                "column `public.patients.contact_tags`",
            )
            .is_err()
        );

        // Lower-env forbids on_element_error: keep on phi.direct
        let keep_on_err = TransformParams {
            on_element_error: Some(unbak_policy::ParseErrorFallback::Keep),
            ..valid.clone()
        };
        assert!(
            validate_transform_params(
                ColumnAction::ArrayMap,
                &keep_on_err,
                Some(PolicyEnvironment::LowerEnv),
                Some(ClassificationLabel::PhiDirect),
                "column `public.patients.contact_tags`",
            )
            .is_err()
        );

        // Lower-env forbids keep element_rule on phi.direct
        let keep_elem = TransformParams {
            element_rule: Some(Box::new(ArrayElementRuleParam {
                action: ColumnAction::Keep,
                key_name: None,
                transform_params: None,
            })),
            ..Default::default()
        };
        assert!(
            validate_transform_params(
                ColumnAction::ArrayMap,
                &keep_elem,
                Some(PolicyEnvironment::LowerEnv),
                Some(ClassificationLabel::PhiDirect),
                "column `public.patients.contact_tags`",
            )
            .is_err()
        );

        // Oversized elem.key_name must be rejected
        let oversized_elem_key = TransformParams {
            element_rule: Some(Box::new(ArrayElementRuleParam {
                action: ColumnAction::Tokenize,
                key_name: Some("k".repeat(MAX_TRANSFORM_PRESET_KEY_NAME_LEN + 1)),
                transform_params: None,
            })),
            ..Default::default()
        };
        let err = validate_transform_params(
            ColumnAction::ArrayMap,
            &oversized_elem_key,
            None,
            None,
            "column `public.patients.contact_tags`",
        )
        .expect_err("oversized elem.key_name must be rejected");
        assert!(err.to_string().contains("exceeds maximum"));
    }

    #[test]
    fn action_requires_key_name_and_policy_validation_rejects_blank_keys() {
        assert!(action_requires_key_name(
            ColumnAction::CharacterSubstitution
        ));
        assert!(action_requires_key_name(ColumnAction::IntegerKey));
        assert!(!action_requires_key_name(ColumnAction::Tokenize));
        assert!(!action_requires_key_name(ColumnAction::Redact));

        for action in [
            ColumnAction::CharacterSubstitution,
            ColumnAction::IntegerKey,
        ] {
            for blank_key in [None, Some(String::new()), Some("   ".to_owned())] {
                let mut def = single_col_policy(Some(ClassificationLabel::PhiDirect), action);
                def.tables[0].columns[0].key_name = blank_key;
                let err = validate_policy_definition(PolicyEnvironment::ProdAnalytics, &def)
                    .expect_err("blank key_name must be rejected");
                assert!(
                    err.to_string().contains(&format!(
                        "action `{}` requires a non-empty `key_name`",
                        action.as_str()
                    )),
                    "unexpected error: {err}"
                );
            }

            // Row rule override with blank key_name must also be rejected.
            let mut overrides = std::collections::BTreeMap::new();
            overrides.insert(
                "col_a".to_owned(),
                RowColumnOverride::Detailed(Box::new(RowColumnOverrideSpec {
                    action,
                    key_name: Some("  ".to_owned()),
                    transform_params: None,
                    preset_id: None,
                })),
            );
            let mut row_def =
                single_col_policy(Some(ClassificationLabel::PhiDirect), ColumnAction::Redact);
            row_def.tables[0].rows.push(PolicyRowRule {
                exclude_when: None,
                when: Some("status = 1".to_owned()),
                column_overrides: overrides,
            });
            let err = validate_policy_definition(PolicyEnvironment::ProdAnalytics, &row_def)
                .expect_err("blank row override key_name must be rejected");
            assert!(
                err.to_string().contains(&format!(
                    "action `{}` requires a non-empty `key_name`",
                    action.as_str()
                )),
                "unexpected row override error: {err}"
            );
        }
    }

    #[test]
    fn array_map_and_composite_leaf_rules_reject_missing_and_whitespace_required_keys() {
        use crate::models::{
            ArrayElementRuleParam, PolicyRowRule, RowColumnOverride, RowColumnOverrideSpec,
        };

        for action in [
            ColumnAction::CharacterSubstitution,
            ColumnAction::IntegerKey,
        ] {
            for blank_key in [None, Some(String::new()), Some("   ".to_owned())] {
                let array_map_params = TransformParams {
                    element_rule: Some(Box::new(ArrayElementRuleParam {
                        action,
                        key_name: blank_key.clone(),
                        transform_params: None,
                    })),
                    ..Default::default()
                };

                // 1. Policy column rule with array_map element_rule.
                let mut def =
                    single_col_policy(Some(ClassificationLabel::PhiDirect), ColumnAction::ArrayMap);
                def.tables[0].columns[0].transform_params = Some(array_map_params.clone());
                let err = validate_policy_definition(PolicyEnvironment::ProdAnalytics, &def)
                    .expect_err("blank array_map element_rule key_name must be rejected");
                let msg = err.to_string();
                assert!(
                    msg.contains("element_rule")
                        && msg.contains(&format!(
                            "action `{}` requires a non-empty `key_name`",
                            action.as_str()
                        )),
                    "unexpected array_map column error: {msg}"
                );

                // 2. Row override with array_map element_rule.
                let mut overrides = std::collections::BTreeMap::new();
                overrides.insert(
                    "col_a".to_owned(),
                    RowColumnOverride::Detailed(Box::new(RowColumnOverrideSpec {
                        action: ColumnAction::ArrayMap,
                        key_name: None,
                        transform_params: Some(array_map_params.clone()),
                        preset_id: None,
                    })),
                );
                let mut row_def =
                    single_col_policy(Some(ClassificationLabel::PhiDirect), ColumnAction::Redact);
                row_def.tables[0].rows.push(PolicyRowRule {
                    exclude_when: None,
                    when: Some("status = 1".to_owned()),
                    column_overrides: overrides,
                });
                let err = validate_policy_definition(PolicyEnvironment::ProdAnalytics, &row_def)
                    .expect_err(
                        "blank array_map row override element_rule key_name must be rejected",
                    );
                let msg = err.to_string();
                assert!(
                    msg.contains("row rule override")
                        && msg.contains("element_rule")
                        && msg.contains(&format!(
                            "action `{}` requires a non-empty `key_name`",
                            action.as_str()
                        )),
                    "unexpected array_map row override error: {msg}"
                );

                // 3. Transform preset with array_map element_rule.
                let err = validate_custom_transform_preset(
                    "Array Element Key Preset",
                    "desc",
                    ColumnAction::ArrayMap,
                    None,
                    Some(&array_map_params),
                )
                .expect_err("blank array_map preset element_rule key_name must be rejected");
                let msg = err.to_string();
                assert!(
                    msg.contains("transform preset element_rule")
                        && msg.contains(&format!(
                            "action `{}` requires a non-empty `key_name`",
                            action.as_str()
                        )),
                    "unexpected array_map preset error: {msg}"
                );
            }

            // Valid non-empty key on array_map element_rule succeeds.
            let valid_params = TransformParams {
                element_rule: Some(Box::new(ArrayElementRuleParam {
                    action,
                    key_name: Some("patient-key".to_owned()),
                    transform_params: None,
                })),
                ..Default::default()
            };
            validate_custom_transform_preset(
                "Valid Array Element Key Preset",
                "desc",
                ColumnAction::ArrayMap,
                None,
                Some(&valid_params),
            )
            .expect("non-empty array_map element_rule key_name must succeed");
        }

        // Optional-key element actions (e.g. tokenize, fake) still allow blank keys.
        for optional_action in [ColumnAction::Tokenize, ColumnAction::Fake] {
            let optional_params = TransformParams {
                element_rule: Some(Box::new(ArrayElementRuleParam {
                    action: optional_action,
                    key_name: None,
                    transform_params: None,
                })),
                ..Default::default()
            };
            validate_custom_transform_preset(
                "Optional Key Array Preset",
                "desc",
                ColumnAction::ArrayMap,
                None,
                Some(&optional_params),
            )
            .expect("optional-key array_map element_rule must allow blank key_name");
        }

        // Composite leaf rules (path_rules, regex_rules, csv_index, csv_default) reject blank
        // character_substitution keys both standalone and nested inside array_map.
        for kind in ["path_rules", "regex_rules", "csv_index", "csv_default"] {
            for blank_key in [None, Some(String::new()), Some("  \t ".to_owned())] {
                let (outer, params, expected_sub_desc) = build_composite_leaf_case(
                    kind,
                    ColumnAction::CharacterSubstitution,
                    blank_key.clone(),
                    None,
                );
                let err = validate_transform_params(
                    outer,
                    &params,
                    Some(PolicyEnvironment::ProdAnalytics),
                    None,
                    "column `dbo.items.payload`",
                )
                .expect_err("blank composite leaf key_name must be rejected");
                let msg = err.to_string();
                assert!(
                    msg.contains(expected_sub_desc)
                        && msg.contains(
                            "action `character_substitution` requires a non-empty `key_name`"
                        ),
                    "kind={kind} unexpected composite leaf error: {msg}"
                );

                // Nested inside array_map.element_rule.
                let nested_array_params = TransformParams {
                    element_rule: Some(Box::new(ArrayElementRuleParam {
                        action: outer,
                        key_name: None,
                        transform_params: Some(Box::new(params)),
                    })),
                    ..Default::default()
                };
                let err = validate_custom_transform_preset(
                    "Nested Composite Preset",
                    "desc",
                    ColumnAction::ArrayMap,
                    None,
                    Some(&nested_array_params),
                )
                .expect_err(
                    "blank composite leaf key_name inside array_map preset must be rejected",
                );
                let msg = err.to_string();
                assert!(
                    msg.contains("transform preset element_rule")
                        && msg.contains(
                            "action `character_substitution` requires a non-empty `key_name`"
                        ),
                    "kind={kind} unexpected nested array_map composite preset error: {msg}"
                );
            }

            let (outer, valid_params, _) = build_composite_leaf_case(
                kind,
                ColumnAction::CharacterSubstitution,
                Some("patient-key".to_owned()),
                None,
            );
            validate_transform_params(
                outer,
                &valid_params,
                Some(PolicyEnvironment::ProdAnalytics),
                None,
                "column `dbo.items.payload`",
            )
            .expect("non-empty composite leaf key_name must succeed");
        }
    }
}
