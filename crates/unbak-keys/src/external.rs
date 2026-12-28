//! External secret store trait, reference syntax validation, and cloud/Vault backends.
//!
//! Enables Unbak to reference connector credentials stored directly in AWS Secrets Manager,
//! Google Cloud Secret Manager, Azure Key Vault, or `HashiCorp` Vault without storing credential
//! ciphertext in Unbak's metadata DB.
//!
//! # Security invariants
//!
//! - `#![forbid(unsafe_code)]`: all HTTP clients use `rustls` (zero `openssl` dependencies).
//! - Resolved secret bytes are immediately wrapped in [`unbak_core::SecretBytes`] and never
//!   embedded in errors, `Debug` output, or tracing logs.
//! - Response bodies are bounded to 1 MiB (`MAX_EXTERNAL_RESPONSE_BYTES`) and requests enforce
//!   explicit timeouts.

use std::collections::BTreeMap;
use std::fmt;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use futures::future::join_all;
use hmac::{Hmac, KeyInit, Mac};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use unbak_core::SecretBytes;
use zeroize::{Zeroize, Zeroizing};

use crate::error::{KeyError, Result};

/// Maximum allowed length in bytes for an external secret reference pointer.
pub const MAX_EXTERNAL_REF_LEN: usize = 512;

/// Maximum response body size accepted from an external secret store (1 MiB).
const MAX_EXTERNAL_RESPONSE_BYTES: usize = 1024 * 1024;

/// Default HTTP request timeout for external secret resolution (10 seconds).
const EXTERNAL_STORE_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// Short HTTP request timeout for backend health checks (3 seconds).
const EXTERNAL_STORE_HEALTH_TIMEOUT: Duration = Duration::from_secs(3);

/// TTL for cached external backend health check results on `GET /api/keys/metadata`.
const HEALTH_CHECK_CACHE_TTL: Duration = Duration::from_secs(30);

/// Safety margin before refreshing cached AWS STS / Pod Identity credentials.
const AWS_CREDS_EXPIRY_SAFETY_MARGIN: Duration = Duration::from_secs(60);

/// Maximum byte size for token files read from disk (64 KiB).
const MAX_TOKEN_FILE_BYTES: u64 = 64 * 1024;

type HmacSha256 = Hmac<Sha256>;

/// Storage backend where a secret's material lives.
#[derive(
    Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum SecretStorageBackend {
    /// Internal AES-256-GCM envelope encryption wrapped by `UNBAK_KEK_FILE` (ADR 0008).
    #[default]
    InternalEnvelope,
    /// AWS Secrets Manager referenced by ARN or secret name.
    AwsSecretsManager,
    /// Google Cloud Secret Manager referenced by resource name.
    GcpSecretManager,
    /// Azure Key Vault referenced by secret URL or `<vault>/<secret>[/<version>]`.
    AzureKeyVault,
    /// `HashiCorp` Vault KV engine referenced by `<mount>/<path>[#<field>]`.
    HashiCorpVault,
}

impl SecretStorageBackend {
    /// All external secret store backends in canonical display order.
    pub const ALL_EXTERNAL: [Self; 4] = [
        Self::AwsSecretsManager,
        Self::GcpSecretManager,
        Self::AzureKeyVault,
        Self::HashiCorpVault,
    ];

    /// Canonical `snake_case` identifier matching API and SQL values.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InternalEnvelope => "internal_envelope",
            Self::AwsSecretsManager => "aws_secrets_manager",
            Self::GcpSecretManager => "gcp_secret_manager",
            Self::AzureKeyVault => "azure_key_vault",
            Self::HashiCorpVault => "hashicorp_vault",
        }
    }

    /// Human-readable display name for UI and operator diagnostics.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::InternalEnvelope => "Internal Envelope",
            Self::AwsSecretsManager => "AWS Secrets Manager",
            Self::GcpSecretManager => "Google Cloud Secret Manager",
            Self::AzureKeyVault => "Azure Key Vault",
            Self::HashiCorpVault => "HashiCorp Vault",
        }
    }

    /// Returns `true` when this backend stores secret values outside Unbak.
    #[must_use]
    pub const fn is_external(self) -> bool {
        !matches!(self, Self::InternalEnvelope)
    }

    /// Actionable configuration hint shown when a backend is not configured.
    #[must_use]
    pub const fn configuration_hint(self) -> &'static str {
        match self {
            Self::InternalEnvelope => "Configure UNBAK_KEK_FILE for internal envelope storage.",
            Self::AwsSecretsManager => {
                "Set UNBAK_AWS_SECRETS_REGION (or AWS_REGION) with AWS credentials or EKS workload identity."
            }
            Self::GcpSecretManager => {
                "Set UNBAK_GCP_SECRETS_ENABLED=true (or UNBAK_GCP_SECRETS_TOKEN_FILE / Workload Identity)."
            }
            Self::AzureKeyVault => {
                "Set UNBAK_AZURE_KEYVAULT_VAULT_URL (or UNBAK_AZURE_KEYVAULT_ENABLED=true) with Azure Workload Identity or token file."
            }
            Self::HashiCorpVault => {
                "Set UNBAK_VAULT_ADDR (or VAULT_ADDR) with UNBAK_VAULT_TOKEN_FILE, VAULT_TOKEN, or UNBAK_VAULT_K8S_ROLE."
            }
        }
    }
}

impl fmt::Display for SecretStorageBackend {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for SecretStorageBackend {
    type Err = KeyError;

    fn from_str(s: &str) -> Result<Self> {
        match s.trim() {
            "internal_envelope" => Ok(Self::InternalEnvelope),
            "aws_secrets_manager" => Ok(Self::AwsSecretsManager),
            "gcp_secret_manager" => Ok(Self::GcpSecretManager),
            "azure_key_vault" => Ok(Self::AzureKeyVault),
            "hashicorp_vault" => Ok(Self::HashiCorpVault),
            _ => Err(KeyError::InvalidMetadata {
                reason: "unsupported storage_backend value",
            }),
        }
    }
}

/// Non-sensitive configuration and health summary for an external secret backend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExternalBackendHealth {
    /// External backend identifier.
    pub backend: SecretStorageBackend,
    /// Human-readable backend name.
    pub label: String,
    /// Whether this backend is configured on the server.
    pub configured: bool,
    /// Whether the backend passed its health check (always `false` when unconfigured).
    pub healthy: bool,
    /// Optional redacted status or remediation message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Validate the syntax of an external secret reference for `backend` without making network calls.
///
/// # Errors
/// Returns [`KeyError::InvalidExternalRef`] if the reference is empty, too long, contains control
/// characters, or violates the target provider's path/ARN format.
pub fn validate_external_ref_syntax(
    backend: SecretStorageBackend,
    external_ref: &str,
) -> Result<()> {
    let trimmed = external_ref.trim();
    let backend_str = backend.as_str();
    if !backend.is_external() {
        return Err(KeyError::InvalidExternalRef {
            backend: backend_str,
            reason: "internal_envelope secrets cannot carry an external_ref".to_owned(),
        });
    }
    if trimmed.is_empty() {
        return Err(KeyError::InvalidExternalRef {
            backend: backend_str,
            reason: "external_ref must be non-empty".to_owned(),
        });
    }
    if trimmed.len() > MAX_EXTERNAL_REF_LEN {
        return Err(KeyError::InvalidExternalRef {
            backend: backend_str,
            reason: format!("external_ref exceeds maximum length of {MAX_EXTERNAL_REF_LEN} bytes"),
        });
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(KeyError::InvalidExternalRef {
            backend: backend_str,
            reason: "external_ref must not contain whitespace or control characters".to_owned(),
        });
    }

    match backend {
        SecretStorageBackend::AwsSecretsManager => validate_aws_ref(trimmed),
        SecretStorageBackend::GcpSecretManager => validate_gcp_ref(trimmed),
        SecretStorageBackend::AzureKeyVault => validate_azure_ref(trimmed),
        SecretStorageBackend::HashiCorpVault => validate_vault_ref(trimmed),
        SecretStorageBackend::InternalEnvelope => unreachable!(),
    }
}

fn validate_aws_ref(value: &str) -> Result<()> {
    let backend = SecretStorageBackend::AwsSecretsManager.as_str();
    if value.starts_with("arn:") {
        let parts: Vec<&str> = value.split(':').collect();
        if parts.len() < 7
            || !matches!(parts[1], "aws" | "aws-cn" | "aws-us-gov")
            || parts[2] != "secretsmanager"
            || parts[3].is_empty()
            || parts[4].len() != 12
            || !parts[4].bytes().all(|b| b.is_ascii_digit())
            || parts[5] != "secret"
            || parts[6].is_empty()
        {
            return Err(KeyError::InvalidExternalRef {
                backend,
                reason: "expected AWS Secrets Manager ARN (arn:aws:secretsmanager:<region>:<account-id>:secret:<name>) or secret name".to_owned(),
            });
        }
        return Ok(());
    }

    let valid_name = value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '+' | '=' | '.' | '@' | '-'));
    if !valid_name {
        return Err(KeyError::InvalidExternalRef {
            backend,
            reason: "AWS secret name may contain only alphanumeric characters and /_+=.@-"
                .to_owned(),
        });
    }
    Ok(())
}

fn validate_gcp_ref(value: &str) -> Result<()> {
    let backend = SecretStorageBackend::GcpSecretManager.as_str();
    let parts: Vec<&str> = value.split('/').collect();
    let valid_len = parts.len() == 4 || parts.len() == 6;
    if !valid_len
        || parts[0] != "projects"
        || parts[1].is_empty()
        || parts[2] != "secrets"
        || parts[3].is_empty()
        || (parts.len() == 6 && (parts[4] != "versions" || parts[5].is_empty()))
    {
        return Err(KeyError::InvalidExternalRef {
            backend,
            reason: "expected GCP Secret Manager resource name `projects/<project>/secrets/<secret>` or `projects/<project>/secrets/<secret>/versions/<version>`".to_owned(),
        });
    }
    let valid_segment = |seg: &str| {
        seg != "."
            && seg != ".."
            && seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    if !valid_segment(parts[1])
        || !valid_segment(parts[3])
        || (parts.len() == 6 && !valid_segment(parts[5]))
    {
        return Err(KeyError::InvalidExternalRef {
            backend,
            reason: "GCP project, secret, and version segments must not be `.` or `..` and may contain only alphanumeric characters, `-`, `_`, or `.`".to_owned(),
        });
    }
    Ok(())
}

fn validate_azure_ref(value: &str) -> Result<()> {
    let backend = SecretStorageBackend::AzureKeyVault.as_str();
    if let Some(rest) = value.strip_prefix("https://") {
        let Some((host, path)) = rest.split_once('/') else {
            return Err(KeyError::InvalidExternalRef {
                backend,
                reason: "expected Azure Key Vault secret URL `https://<vault>.vault.azure.net/secrets/<name>[/<version>]`".to_owned(),
            });
        };
        if !is_valid_azure_vault_host(host) {
            return Err(KeyError::InvalidExternalRef {
                backend,
                reason: "Azure Key Vault URL host must end with `.vault.azure.net`, `.vault.usgovcloudapi.net`, or `.vault.azure.cn`".to_owned(),
            });
        }
        let segments: Vec<&str> = path.split('/').collect();
        if (segments.len() != 2 && segments.len() != 3)
            || segments[0] != "secrets"
            || !is_valid_azure_secret_name(segments[1])
            || (segments.len() == 3 && !is_valid_azure_version(segments[2]))
        {
            return Err(KeyError::InvalidExternalRef {
                backend,
                reason:
                    "expected Azure Key Vault path `/secrets/<name>` or `/secrets/<name>/<version>`"
                        .to_owned(),
            });
        }
        return Ok(());
    }

    // Short form: <vault-name>/<secret-name>[/<version>] or <secret-name> when vault URL is configured.
    let segments: Vec<&str> = value.split('/').collect();
    match segments.as_slice() {
        [name] if is_valid_azure_secret_name(name) => Ok(()),
        [vault, name]
            if is_valid_azure_vault_name(vault) && is_valid_azure_secret_name(name) =>
        {
            Ok(())
        }
        [vault, name, ver]
            if is_valid_azure_vault_name(vault)
                && is_valid_azure_secret_name(name)
                && is_valid_azure_version(ver) =>
        {
            Ok(())
        }
        _ => Err(KeyError::InvalidExternalRef {
            backend,
            reason: "expected Azure Key Vault URL `https://<vault>.vault.azure.net/secrets/<name>[/<version>]` or `<vault>/<secret>[/<version>]`".to_owned(),
        }),
    }
}

fn is_valid_azure_vault_name(vault: &str) -> bool {
    let bytes = vault.as_bytes();
    (3..=24).contains(&bytes.len())
        && bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
        && !vault.contains("--")
        && vault.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn is_valid_azure_vault_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    let suffix = [
        ".vault.azure.net",
        ".vault.usgovcloudapi.net",
        ".vault.azure.cn",
    ]
    .into_iter()
    .find(|s| lower.ends_with(s));
    let Some(suffix) = suffix else {
        return false;
    };
    let vault = &lower[..lower.len() - suffix.len()];
    is_valid_azure_vault_name(vault)
}

fn is_valid_azure_secret_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 127
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn is_valid_azure_version(version: &str) -> bool {
    !version.is_empty() && version.len() <= 64 && version.chars().all(|c| c.is_ascii_alphanumeric())
}

fn validate_vault_ref(value: &str) -> Result<()> {
    let backend = SecretStorageBackend::HashiCorpVault.as_str();
    let (path_part, field_part) = match value.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (value, None),
    };
    if let Some(field) = field_part
        && (field.is_empty()
            || !field
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
    {
        return Err(KeyError::InvalidExternalRef {
            backend,
            reason: "Vault field selector after `#` must be non-empty and contain only alphanumeric, `_`, `-`, or `.` characters".to_owned(),
        });
    }
    let trimmed_path = path_part.trim_start_matches('/');
    let segments: Vec<&str> = trimmed_path.split('/').collect();
    if segments.len() < 2
        || segments
            .iter()
            .any(|seg| seg.is_empty() || *seg == "." || *seg == "..")
    {
        return Err(KeyError::InvalidExternalRef {
            backend,
            reason: "expected Vault KV path `<mount>/<secret-path>[#<field>]` (for example `secret/prod/postgres#password`)".to_owned(),
        });
    }
    if !trimmed_path
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '.'))
    {
        return Err(KeyError::InvalidExternalRef {
            backend,
            reason: "Vault path contains unsupported characters".to_owned(),
        });
    }
    Ok(())
}

/// Asynchronous external secret manager backend resolving reference pointers into zeroizing
/// [`SecretBytes`] buffers.
#[async_trait]
pub trait ExternalSecretStore: Send + Sync {
    /// Backend identifier implemented by this store.
    fn backend(&self) -> SecretStorageBackend;

    /// Resolve `external_ref` from the external secret manager into zeroizing [`SecretBytes`].
    ///
    /// # Errors
    /// Returns redacted [`KeyError`] variants without ever embedding secret values.
    async fn resolve_secret(&self, external_ref: &str) -> Result<SecretBytes>;

    /// Validate reference syntax and verify read access without returning plaintext.
    ///
    /// # Errors
    /// Returns [`KeyError::InvalidExternalRef`], [`KeyError::ExternalAccessDenied`],
    /// [`KeyError::ExternalSecretNotFound`], or [`KeyError::ExternalStoreError`].
    async fn validate_ref(&self, external_ref: &str) -> Result<()> {
        validate_external_ref_syntax(self.backend(), external_ref)?;
        let secret = self.resolve_secret(external_ref).await?;
        if secret.expose_secret().is_empty() {
            return Err(KeyError::ExternalStoreError {
                backend: self.backend().as_str(),
                reason: "resolved secret payload is empty".to_owned(),
            });
        }
        drop(secret);
        Ok(())
    }

    /// Perform a non-sensitive health check for `GET /api/keys/metadata`.
    async fn health_check(&self) -> ExternalBackendHealth;
}

/// Build a hardened `reqwest::Client` using `rustls` with bounded timeout and no redirects.
fn build_http_client(timeout: Duration) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|err| KeyError::ExternalStoreError {
            backend: "http",
            reason: format!(
                "failed to initialize rustls HTTP client: {}",
                err.without_url()
            ),
        })
}

async fn read_bounded_body(
    mut resp: reqwest::Response,
    backend: &'static str,
) -> Result<Zeroizing<Vec<u8>>> {
    let mut buf = Zeroizing::new(Vec::new());
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|err| KeyError::ExternalStoreError {
            backend,
            reason: format!("failed reading response stream: {}", err.without_url()),
        })?
    {
        if buf.len().saturating_add(chunk.len()) > MAX_EXTERNAL_RESPONSE_BYTES {
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: format!(
                    "external secret store response exceeded {MAX_EXTERNAL_RESPONSE_BYTES} bytes"
                ),
            });
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn read_secret_file(path: &Path, context: &'static str) -> Result<Zeroizing<String>> {
    let file = File::open(path).map_err(|source| KeyError::Io { context, source })?;
    let mut raw = Zeroizing::new(Vec::new());
    file.take(MAX_TOKEN_FILE_BYTES.saturating_add(1))
        .read_to_end(&mut raw)
        .map_err(|source| KeyError::Io { context, source })?;
    if u64::try_from(raw.len()).unwrap_or(u64::MAX) > MAX_TOKEN_FILE_BYTES {
        return Err(KeyError::InvalidKeyFile {
            path: path.display().to_string(),
            reason: format!("token file exceeds {MAX_TOKEN_FILE_BYTES} bytes"),
        });
    }
    let text = Zeroizing::new(String::from_utf8(std::mem::take(&mut *raw)).map_err(|_| {
        KeyError::InvalidKeyFile {
            path: path.display().to_string(),
            reason: "token file is not valid UTF-8".to_owned(),
        }
    })?);
    let trimmed = Zeroizing::new(text.trim().to_owned());
    if trimmed.is_empty() {
        return Err(KeyError::InvalidKeyFile {
            path: path.display().to_string(),
            reason: "token file is empty".to_owned(),
        });
    }
    Ok(trimmed)
}

/// Recursively zeroize all string values inside a `serde_json::Value` tree.
fn zeroize_json_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::String(s) => s.zeroize(),
        serde_json::Value::Array(items) => {
            for item in items {
                zeroize_json_value(item);
            }
        }
        serde_json::Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                zeroize_json_value(v);
            }
        }
        serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::Number(_) => {}
    }
}

/// RAII wrapper that recursively zeroizes all strings inside a parsed `serde_json::Value` on drop.
struct ZeroizingJson(serde_json::Value);

impl Drop for ZeroizingJson {
    fn drop(&mut self) {
        zeroize_json_value(&mut self.0);
    }
}

/// Percent-encode a string for `application/x-www-form-urlencoded` form bodies (RFC 3986 unreserved).
fn form_urlencode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 1. AWS Secrets Manager (SigV4 + GetSecretValue)
// ---------------------------------------------------------------------------

/// Configuration for [`AwsSecretsManagerStore`].
#[derive(Clone, Default)]
pub struct AwsSecretsManagerConfig {
    /// AWS region (for example `us-east-1`).
    pub region: String,
    /// Optional custom endpoint URL (for VPC endpoints or local mock tests).
    pub endpoint: Option<String>,
    /// Static AWS access key ID (`AWS_ACCESS_KEY_ID`).
    pub access_key_id: Option<String>,
    /// Static AWS secret access key (`AWS_SECRET_ACCESS_KEY`, zeroized on drop).
    pub secret_access_key: Option<Zeroizing<String>>,
    /// Optional static AWS session token (`AWS_SESSION_TOKEN`).
    pub session_token: Option<Zeroizing<String>>,
    /// Optional IAM role ARN for EKS IRSA (`AWS_ROLE_ARN`).
    pub role_arn: Option<String>,
    /// Optional OIDC web identity token file path for EKS IRSA (`AWS_WEB_IDENTITY_TOKEN_FILE`).
    pub web_identity_token_file: Option<PathBuf>,
    /// Optional STS session name for IRSA (`AWS_ROLE_SESSION_NAME`, defaults to `unbak-secrets`).
    pub role_session_name: Option<String>,
    /// Optional STS endpoint URL override (defaults to `https://sts.<region>.amazonaws.com/`).
    pub sts_endpoint: Option<String>,
    /// Optional EKS Pod Identity / ECS container credentials endpoint (`AWS_CONTAINER_CREDENTIALS_FULL_URI`).
    pub container_credentials_uri: Option<String>,
    /// Optional EKS Pod Identity authorization token file (`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`).
    pub container_authorization_token_file: Option<PathBuf>,
}

impl fmt::Debug for AwsSecretsManagerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AwsSecretsManagerConfig")
            .field("region", &self.region)
            .field("endpoint", &self.endpoint)
            .field("has_static_credentials", &self.access_key_id.is_some())
            .field("has_session_token", &self.session_token.is_some())
            .field(
                "has_irsa",
                &(self.role_arn.is_some() && self.web_identity_token_file.is_some()),
            )
            .field(
                "has_pod_identity",
                &self.container_credentials_uri.is_some(),
            )
            .finish_non_exhaustive()
    }
}

#[derive(Clone)]
struct ResolvedAwsCredentials {
    access_key_id: Zeroizing<String>,
    secret_access_key: Zeroizing<String>,
    session_token: Option<Zeroizing<String>>,
    expires_at: Option<Instant>,
}

/// AWS Secrets Manager external secret store using pure-Rust `SigV4` (`HMAC-SHA256`) over `rustls`.
pub struct AwsSecretsManagerStore {
    config: AwsSecretsManagerConfig,
    client: reqwest::Client,
    health_client: reqwest::Client,
    cached_creds: RwLock<Option<ResolvedAwsCredentials>>,
}

impl fmt::Debug for AwsSecretsManagerStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AwsSecretsManagerStore")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl AwsSecretsManagerStore {
    /// Construct an [`AwsSecretsManagerStore`] from explicit configuration.
    ///
    /// # Errors
    /// Returns [`KeyError::ExternalStoreError`] if the HTTP client cannot be initialized or
    /// `region` is empty.
    pub fn new(config: AwsSecretsManagerConfig) -> Result<Self> {
        if config.region.trim().is_empty() {
            return Err(KeyError::ExternalStoreError {
                backend: SecretStorageBackend::AwsSecretsManager.as_str(),
                reason: "AWS region must be non-empty".to_owned(),
            });
        }
        Ok(Self {
            config,
            client: build_http_client(EXTERNAL_STORE_REQUEST_TIMEOUT)?,
            health_client: build_http_client(EXTERNAL_STORE_HEALTH_TIMEOUT)?,
            cached_creds: RwLock::new(None),
        })
    }

    fn endpoint_url(&self) -> String {
        self.config.endpoint.clone().unwrap_or_else(|| {
            format!(
                "https://secretsmanager.{}.amazonaws.com/",
                self.config.region
            )
        })
    }

    fn sts_endpoint_url(&self) -> String {
        self.config
            .sts_endpoint
            .clone()
            .unwrap_or_else(|| format!("https://sts.{}.amazonaws.com/", self.config.region))
    }

    fn has_credential_source(&self) -> bool {
        (self.config.access_key_id.is_some() && self.config.secret_access_key.is_some())
            || self.config.container_credentials_uri.is_some()
            || (self.config.role_arn.is_some() && self.config.web_identity_token_file.is_some())
    }

    async fn resolve_credentials(&self) -> Result<ResolvedAwsCredentials> {
        let backend = SecretStorageBackend::AwsSecretsManager.as_str();
        if let (Some(access), Some(secret)) = (
            self.config.access_key_id.as_deref(),
            self.config.secret_access_key.as_ref(),
        ) {
            return Ok(ResolvedAwsCredentials {
                access_key_id: Zeroizing::new(access.to_owned()),
                secret_access_key: secret.clone(),
                session_token: self.config.session_token.clone(),
                expires_at: None,
            });
        }

        if let Ok(guard) = self.cached_creds.read()
            && let Some(ref cached) = *guard
            && cached
                .expires_at
                .is_some_and(|exp| exp > Instant::now() + AWS_CREDS_EXPIRY_SAFETY_MARGIN)
        {
            return Ok(cached.clone());
        }

        if let Some(ref uri) = self.config.container_credentials_uri {
            let creds = self.fetch_pod_identity_credentials(uri).await?;
            if let Ok(mut guard) = self.cached_creds.write() {
                *guard = Some(creds.clone());
            }
            return Ok(creds);
        }

        if let (Some(role_arn), Some(token_file)) = (
            self.config.role_arn.as_deref(),
            self.config.web_identity_token_file.as_deref(),
        ) {
            let creds = self.fetch_irsa_credentials(role_arn, token_file).await?;
            if let Ok(mut guard) = self.cached_creds.write() {
                *guard = Some(creds.clone());
            }
            return Ok(creds);
        }

        Err(KeyError::ExternalAccessDenied {
            backend,
            hint: "AWS credentials are not configured; attach an IAM role via EKS Pod Identity/IRSA or set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.".to_owned(),
        })
    }

    async fn fetch_pod_identity_credentials(&self, uri: &str) -> Result<ResolvedAwsCredentials> {
        let backend = SecretStorageBackend::AwsSecretsManager.as_str();
        let mut req = self.client.get(uri);
        if let Some(ref auth_file) = self.config.container_authorization_token_file {
            let auth_token =
                read_secret_file(auth_file, "reading AWS container authorization token file")?;
            req = req.header("Authorization", auth_token.as_str());
        }
        let resp = req
            .send()
            .await
            .map_err(|err| KeyError::ExternalAccessDenied {
                backend,
                hint: format!(
                    "Failed to fetch EKS Pod Identity credentials: {}",
                    err.without_url()
                ),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;
        if !status.is_success() {
            return Err(KeyError::ExternalAccessDenied {
                backend,
                hint: format!(
                    "AWS Pod Identity endpoint returned HTTP {}; verify Pod Identity association.",
                    status.as_u16()
                ),
            });
        }
        let mut parsed: AwsPodIdentityResponse =
            serde_json::from_slice(&raw_body).map_err(|_| KeyError::ExternalStoreError {
                backend,
                reason: "AWS Pod Identity endpoint returned an unexpected JSON response".to_owned(),
            })?;
        let access_key_id = Zeroizing::new(std::mem::take(&mut parsed.access_key_id));
        let secret_access_key = Zeroizing::new(std::mem::take(&mut parsed.secret_access_key));
        let session_token = parsed
            .token
            .take()
            .filter(|t| !t.is_empty())
            .map(Zeroizing::new);
        if access_key_id.is_empty() || secret_access_key.is_empty() {
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: "AWS Pod Identity response is missing credentials".to_owned(),
            });
        }
        let expires_at = parsed
            .expiration
            .as_deref()
            .and_then(parse_aws_expiration_to_instant)
            .or_else(|| Some(Instant::now() + Duration::from_secs(300)));
        Ok(ResolvedAwsCredentials {
            access_key_id,
            secret_access_key,
            session_token,
            expires_at,
        })
    }

    async fn fetch_irsa_credentials(
        &self,
        role_arn: &str,
        token_file: &Path,
    ) -> Result<ResolvedAwsCredentials> {
        let backend = SecretStorageBackend::AwsSecretsManager.as_str();
        let jwt = read_secret_file(token_file, "reading AWS web identity token file")?;
        let session_name = self
            .config
            .role_session_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("unbak-secrets");
        let form_body = Zeroizing::new(format!(
            "Action=AssumeRoleWithWebIdentity&Version=2011-06-15&RoleArn={}&RoleSessionName={}&WebIdentityToken={}",
            form_urlencode(role_arn),
            form_urlencode(session_name),
            form_urlencode(jwt.as_str()),
        ));
        let sts_url = self.sts_endpoint_url();
        let resp = self
            .client
            .post(&sts_url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Accept", "application/json")
            .body(form_body.as_bytes().to_vec())
            .send()
            .await
            .map_err(|err| KeyError::ExternalAccessDenied {
                backend,
                hint: format!(
                    "Failed calling AWS STS AssumeRoleWithWebIdentity: {}",
                    err.without_url()
                ),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;
        if !status.is_success() {
            return Err(KeyError::ExternalAccessDenied {
                backend,
                hint: format!(
                    "AWS STS AssumeRoleWithWebIdentity returned HTTP {}; verify IAM role trust policy and OIDC provider.",
                    status.as_u16()
                ),
            });
        }

        if let Ok(mut parsed) = serde_json::from_slice::<AwsStsJsonEnvelope>(&raw_body)
            && let Some(mut creds) = parsed
                .response
                .take()
                .and_then(|r| r.result)
                .and_then(|r| r.credentials)
        {
            let access_key_id = Zeroizing::new(std::mem::take(&mut creds.access_key_id));
            let secret_access_key = Zeroizing::new(std::mem::take(&mut creds.secret_access_key));
            let session_token = Zeroizing::new(std::mem::take(&mut creds.session_token));
            if access_key_id.is_empty() || secret_access_key.is_empty() || session_token.is_empty()
            {
                return Err(KeyError::ExternalStoreError {
                    backend,
                    reason: "AWS STS response contained empty credentials".to_owned(),
                });
            }
            let expires_at = creds
                .expiration
                .and_then(parse_sts_epoch_to_instant)
                .or_else(|| Some(Instant::now() + Duration::from_mins(15)));
            return Ok(ResolvedAwsCredentials {
                access_key_id,
                secret_access_key,
                session_token: Some(session_token),
                expires_at,
            });
        }

        // Fallback for STS endpoints that return XML despite `Accept: application/json`.
        let xml = Zeroizing::new(String::from_utf8_lossy(&raw_body).into_owned());
        let access_key_id = extract_xml_tag(&xml, "AccessKeyId").map(Zeroizing::new);
        let secret_access_key = extract_xml_tag(&xml, "SecretAccessKey").map(Zeroizing::new);
        let session_token = extract_xml_tag(&xml, "SessionToken").map(Zeroizing::new);
        let expiration = extract_xml_tag(&xml, "Expiration");
        if let (Some(ak), Some(sk), Some(st)) = (access_key_id, secret_access_key, session_token) {
            let expires_at = expiration
                .as_deref()
                .and_then(parse_aws_expiration_to_instant)
                .or_else(|| Some(Instant::now() + Duration::from_mins(15)));
            return Ok(ResolvedAwsCredentials {
                access_key_id: ak,
                secret_access_key: sk,
                session_token: Some(st),
                expires_at,
            });
        }

        Err(KeyError::ExternalStoreError {
            backend,
            reason: "AWS STS AssumeRoleWithWebIdentity returned an unexpected response".to_owned(),
        })
    }
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    let value = xml[start..end].trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_owned())
    }
}

fn parse_aws_expiration_to_instant(rfc3339: &str) -> Option<Instant> {
    let ts: Timestamp = rfc3339.parse().ok()?;
    let secs = ts.as_second().checked_sub(Timestamp::now().as_second())?;
    if secs <= 0 {
        None
    } else {
        Some(Instant::now() + Duration::from_secs(u64::try_from(secs).ok()?))
    }
}

fn parse_sts_epoch_to_instant(epoch_secs: f64) -> Option<Instant> {
    #[expect(clippy::cast_possible_truncation)]
    let exp_secs = epoch_secs as i64;
    let remaining = exp_secs.checked_sub(Timestamp::now().as_second())?;
    if remaining <= 0 {
        None
    } else {
        Some(Instant::now() + Duration::from_secs(u64::try_from(remaining).ok()?))
    }
}

#[derive(Deserialize)]
struct AwsPodIdentityResponse {
    #[serde(rename = "AccessKeyId")]
    access_key_id: String,
    #[serde(rename = "SecretAccessKey")]
    secret_access_key: String,
    #[serde(rename = "Token")]
    token: Option<String>,
    #[serde(rename = "Expiration")]
    expiration: Option<String>,
}

impl Drop for AwsPodIdentityResponse {
    fn drop(&mut self) {
        self.access_key_id.zeroize();
        self.secret_access_key.zeroize();
        if let Some(ref mut tok) = self.token {
            tok.zeroize();
        }
    }
}

#[derive(Deserialize)]
struct AwsStsJsonEnvelope {
    #[serde(rename = "AssumeRoleWithWebIdentityResponse")]
    response: Option<AwsStsJsonResponse>,
}

#[derive(Deserialize)]
struct AwsStsJsonResponse {
    #[serde(rename = "AssumeRoleWithWebIdentityResult")]
    result: Option<AwsStsJsonResult>,
}

#[derive(Deserialize)]
struct AwsStsJsonResult {
    #[serde(rename = "Credentials")]
    credentials: Option<AwsStsCredentials>,
}

#[derive(Deserialize)]
struct AwsStsCredentials {
    #[serde(rename = "AccessKeyId")]
    access_key_id: String,
    #[serde(rename = "SecretAccessKey")]
    secret_access_key: String,
    #[serde(rename = "SessionToken")]
    session_token: String,
    #[serde(rename = "Expiration")]
    expiration: Option<f64>,
}

impl Drop for AwsStsCredentials {
    fn drop(&mut self) {
        self.access_key_id.zeroize();
        self.secret_access_key.zeroize();
        self.session_token.zeroize();
    }
}

#[derive(Deserialize)]
struct AwsGetSecretValueResponse {
    #[serde(rename = "SecretString")]
    secret_string: Option<String>,
    #[serde(rename = "SecretBinary")]
    secret_binary: Option<String>,
}

impl Drop for AwsGetSecretValueResponse {
    fn drop(&mut self) {
        if let Some(ref mut s) = self.secret_string {
            s.zeroize();
        }
        if let Some(ref mut b) = self.secret_binary {
            b.zeroize();
        }
    }
}

#[derive(Deserialize)]
struct AwsErrorResponse {
    #[serde(rename = "__type")]
    error_type: Option<String>,
}

#[expect(clippy::too_many_arguments)]
fn sign_aws_sigv4(
    method: &str,
    host: &str,
    canonical_uri: &str,
    target: &str,
    body: &[u8],
    region: &str,
    access_key: &str,
    secret_key: &str,
    session_token: Option<&str>,
    now: Timestamp,
) -> (String, String) {
    let amz_date = now.strftime("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.strftime("%Y%m%d").to_string();
    let payload_hash = hex::encode(Sha256::digest(body));

    let (canonical_headers, signed_headers) = if let Some(tok) = session_token {
        (
            format!(
                "content-type:application/x-amz-json-1.1\nhost:{host}\nx-amz-date:{amz_date}\nx-amz-security-token:{tok}\nx-amz-target:{target}\n"
            ),
            "content-type;host;x-amz-date;x-amz-security-token;x-amz-target",
        )
    } else {
        (
            format!(
                "content-type:application/x-amz-json-1.1\nhost:{host}\nx-amz-date:{amz_date}\nx-amz-target:{target}\n"
            ),
            "content-type;host;x-amz-date;x-amz-target",
        )
    };

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );
    let credential_scope = format!("{date_stamp}/{region}/secretsmanager/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{}",
        hex::encode(Sha256::digest(canonical_request.as_bytes()))
    );

    let k_secret = Zeroizing::new(format!("AWS4{secret_key}"));
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(k_date.as_slice(), region.as_bytes());
    let k_service = hmac_sha256(k_region.as_slice(), b"secretsmanager");
    let k_signing = hmac_sha256(k_service.as_slice(), b"aws4_request");
    let signature = hex::encode(hmac_sha256(k_signing.as_slice(), string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );
    (amz_date, authorization)
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Zeroizing<[u8; 32]> {
    #[expect(clippy::expect_used)]
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC-SHA256 accepts keys of any length");
    mac.update(data);
    let bytes: [u8; 32] = mac.finalize().into_bytes().into();
    Zeroizing::new(bytes)
}

fn extract_host_and_path(url: &str) -> Result<(String, String)> {
    let parsed = reqwest::Url::parse(url).map_err(|_| KeyError::ExternalStoreError {
        backend: SecretStorageBackend::AwsSecretsManager.as_str(),
        reason: "invalid AWS Secrets Manager endpoint URL".to_owned(),
    })?;
    let host = parsed
        .host_str()
        .ok_or_else(|| KeyError::ExternalStoreError {
            backend: SecretStorageBackend::AwsSecretsManager.as_str(),
            reason: "AWS Secrets Manager endpoint URL is missing a host".to_owned(),
        })?;
    let host_header = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let path = if parsed.path().is_empty() {
        "/".to_owned()
    } else {
        parsed.path().to_owned()
    };
    Ok((host_header, path))
}

#[async_trait]
impl ExternalSecretStore for AwsSecretsManagerStore {
    fn backend(&self) -> SecretStorageBackend {
        SecretStorageBackend::AwsSecretsManager
    }

    async fn resolve_secret(&self, external_ref: &str) -> Result<SecretBytes> {
        let backend = self.backend().as_str();
        validate_external_ref_syntax(self.backend(), external_ref)?;
        let creds = self.resolve_credentials().await?;
        let url = self.endpoint_url();
        let (host, canonical_uri) = extract_host_and_path(&url)?;
        let body = serde_json::to_vec(&serde_json::json!({ "SecretId": external_ref.trim() }))
            .map_err(|_| KeyError::ExternalStoreError {
                backend,
                reason: "failed to encode GetSecretValue request".to_owned(),
            })?;
        let target = "secretsmanager.GetSecretValue";
        let (amz_date, auth_header) = sign_aws_sigv4(
            "POST",
            &host,
            &canonical_uri,
            target,
            &body,
            &self.config.region,
            creds.access_key_id.as_str(),
            creds.secret_access_key.as_str(),
            creds.session_token.as_deref().map(String::as_str),
            Timestamp::now(),
        );

        let mut req = self
            .client
            .post(&url)
            .header("Content-Type", "application/x-amz-json-1.1")
            .header("X-Amz-Target", target)
            .header("X-Amz-Date", amz_date)
            .header("Authorization", auth_header)
            .body(body);
        if let Some(ref tok) = creds.session_token {
            req = req.header("X-Amz-Security-Token", tok.as_str());
        }

        let resp = req
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!(
                    "request to AWS Secrets Manager failed: {}",
                    err.without_url()
                ),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;

        if !status.is_success() {
            let err_type = serde_json::from_slice::<AwsErrorResponse>(&raw_body)
                .ok()
                .and_then(|e| e.error_type)
                .unwrap_or_default();
            if status.as_u16() == 403
                || err_type.contains("AccessDenied")
                || err_type.contains("UnrecognizedClient")
                || err_type.contains("InvalidSignature")
            {
                return Err(KeyError::ExternalAccessDenied {
                    backend,
                    hint: "Grant `secretsmanager:GetSecretValue` (and `kms:Decrypt` if CMK-encrypted) to the Unbak IAM role for this secret ARN.".to_owned(),
                });
            }
            if status.as_u16() == 404 || err_type.contains("ResourceNotFound") {
                return Err(KeyError::ExternalSecretNotFound {
                    backend,
                    hint: "Verify the AWS Secrets Manager ARN/name and region match an existing, non-deleted secret.".to_owned(),
                });
            }
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: format!("AWS Secrets Manager returned HTTP {}", status.as_u16()),
            });
        }

        let mut parsed: AwsGetSecretValueResponse =
            serde_json::from_slice(&raw_body).map_err(|_| KeyError::ExternalStoreError {
                backend,
                reason: "AWS Secrets Manager returned an unexpected JSON response".to_owned(),
            })?;
        if let Some(secret_str) = parsed.secret_string.take() {
            return Ok(SecretBytes::new(secret_str.into_bytes()));
        }
        if let Some(secret_b64) = parsed.secret_binary.take().map(Zeroizing::new) {
            let decoded =
                B64.decode(secret_b64.trim())
                    .map_err(|_| KeyError::ExternalStoreError {
                        backend,
                        reason: "AWS Secrets Manager returned invalid base64 in SecretBinary"
                            .to_owned(),
                    })?;
            return Ok(SecretBytes::new(decoded));
        }
        Err(KeyError::ExternalStoreError {
            backend,
            reason: "AWS Secrets Manager response contained neither SecretString nor SecretBinary"
                .to_owned(),
        })
    }

    async fn health_check(&self) -> ExternalBackendHealth {
        if !self.has_credential_source() {
            return ExternalBackendHealth {
                backend: self.backend(),
                label: self.backend().label().to_owned(),
                configured: true,
                healthy: false,
                message: Some(
                    "Region configured, but AWS IAM credentials are not available in this environment."
                        .to_owned(),
                ),
            };
        }
        let reachable = self
            .health_client
            .head(self.endpoint_url())
            .send()
            .await
            .is_ok();
        ExternalBackendHealth {
            backend: self.backend(),
            label: self.backend().label().to_owned(),
            configured: true,
            healthy: reachable,
            message: Some(if reachable {
                format!(
                    "AWS Secrets Manager reachable in region `{}`.",
                    self.config.region
                )
            } else {
                format!(
                    "Unable to reach AWS Secrets Manager endpoint for region `{}`.",
                    self.config.region
                )
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Google Cloud Secret Manager (REST v1)
// ---------------------------------------------------------------------------

/// Configuration for [`GcpSecretManagerStore`].
#[derive(Clone)]
pub struct GcpSecretManagerConfig {
    /// Base API endpoint (default `https://secretmanager.googleapis.com`).
    pub endpoint: String,
    /// Optional path to a file containing a GCP `OAuth2` bearer token.
    pub token_file: Option<PathBuf>,
    /// Optional direct `OAuth2` bearer token (zeroized on drop).
    pub access_token: Option<Zeroizing<String>>,
    /// Optional GCE metadata server token URL for Workload Identity.
    pub metadata_token_url: Option<String>,
}

impl fmt::Debug for GcpSecretManagerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GcpSecretManagerConfig")
            .field("endpoint", &self.endpoint)
            .field("has_token_file", &self.token_file.is_some())
            .field("has_access_token", &self.access_token.is_some())
            .field("has_metadata_token_url", &self.metadata_token_url.is_some())
            .finish()
    }
}

/// Google Cloud Secret Manager external secret store over `rustls`.
pub struct GcpSecretManagerStore {
    config: GcpSecretManagerConfig,
    client: reqwest::Client,
    health_client: reqwest::Client,
}

impl fmt::Debug for GcpSecretManagerStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GcpSecretManagerStore")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl GcpSecretManagerStore {
    /// Construct a [`GcpSecretManagerStore`] from explicit configuration.
    ///
    /// # Errors
    /// Returns [`KeyError::ExternalStoreError`] if the HTTP client cannot be initialized.
    pub fn new(config: GcpSecretManagerConfig) -> Result<Self> {
        Ok(Self {
            config,
            client: build_http_client(EXTERNAL_STORE_REQUEST_TIMEOUT)?,
            health_client: build_http_client(EXTERNAL_STORE_HEALTH_TIMEOUT)?,
        })
    }

    async fn bearer_token(&self) -> Result<Zeroizing<String>> {
        let backend = self.backend().as_str();
        if let Some(ref path) = self.config.token_file {
            return read_secret_file(path, "reading GCP Secret Manager token file");
        }
        if let Some(ref tok) = self.config.access_token {
            return Ok(tok.clone());
        }
        if let Some(ref meta_url) = self.config.metadata_token_url {
            let resp = self
                .client
                .get(meta_url)
                .header("Metadata-Flavor", "Google")
                .send()
                .await
                .map_err(|_| KeyError::ExternalAccessDenied {
                    backend,
                    hint: "Unable to acquire GCP Workload Identity token from metadata server; configure GKE Workload Identity or UNBAK_GCP_SECRETS_TOKEN_FILE.".to_owned(),
                })?;
            if !resp.status().is_success() {
                return Err(KeyError::ExternalAccessDenied {
                    backend,
                    hint: "GCP metadata server denied access token request; verify ServiceAccount Workload Identity binding.".to_owned(),
                });
            }
            let body = read_bounded_body(resp, backend).await?;
            let mut parsed: MetadataTokenResponse =
                serde_json::from_slice(&body).map_err(|_| KeyError::ExternalStoreError {
                    backend,
                    reason: "unexpected token payload from GCP metadata server".to_owned(),
                })?;
            return Ok(Zeroizing::new(std::mem::take(&mut parsed.access_token)));
        }
        Err(KeyError::ExternalAccessDenied {
            backend,
            hint: "Configure GCP Workload Identity or UNBAK_GCP_SECRETS_TOKEN_FILE.".to_owned(),
        })
    }
}

#[derive(Deserialize)]
struct MetadataTokenResponse {
    access_token: String,
}

impl Drop for MetadataTokenResponse {
    fn drop(&mut self) {
        self.access_token.zeroize();
    }
}

#[derive(Deserialize)]
struct GcpAccessSecretVersionResponse {
    payload: Option<GcpSecretPayload>,
}

#[derive(Deserialize)]
struct GcpSecretPayload {
    data: Option<String>,
}

impl Drop for GcpSecretPayload {
    fn drop(&mut self) {
        if let Some(ref mut d) = self.data {
            d.zeroize();
        }
    }
}

#[async_trait]
impl ExternalSecretStore for GcpSecretManagerStore {
    fn backend(&self) -> SecretStorageBackend {
        SecretStorageBackend::GcpSecretManager
    }

    async fn resolve_secret(&self, external_ref: &str) -> Result<SecretBytes> {
        let backend = self.backend().as_str();
        validate_external_ref_syntax(self.backend(), external_ref)?;
        let token = self.bearer_token().await?;
        let trimmed = external_ref.trim();
        let resource = if trimmed.contains("/versions/") {
            trimmed.to_owned()
        } else {
            format!("{trimmed}/versions/latest")
        };
        let base = self.config.endpoint.trim_end_matches('/');
        let url = format!("{base}/v1/{resource}:access");

        let resp = self
            .client
            .get(&url)
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!(
                    "request to Google Cloud Secret Manager failed: {}",
                    err.without_url()
                ),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;

        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(KeyError::ExternalAccessDenied {
                backend,
                hint: "Grant `roles/secretmanager.secretAccessor` to the Unbak GCP service account for this secret.".to_owned(),
            });
        }
        if status.as_u16() == 404 {
            return Err(KeyError::ExternalSecretNotFound {
                backend,
                hint: "Verify the GCP Secret Manager resource name `projects/<project>/secrets/<secret>[/versions/<version>]` exists.".to_owned(),
            });
        }
        if !status.is_success() {
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: format!(
                    "Google Cloud Secret Manager returned HTTP {}",
                    status.as_u16()
                ),
            });
        }

        let mut parsed: GcpAccessSecretVersionResponse = serde_json::from_slice(&raw_body)
            .map_err(|_| KeyError::ExternalStoreError {
                backend,
                reason: "Google Cloud Secret Manager returned an unexpected JSON response"
                    .to_owned(),
            })?;
        let data_b64 = parsed
            .payload
            .take()
            .and_then(|mut p| p.data.take())
            .map(Zeroizing::new)
            .ok_or_else(|| KeyError::ExternalStoreError {
                backend,
                reason: "Google Cloud Secret Manager response is missing `payload.data`".to_owned(),
            })?;
        let decoded = B64
            .decode(data_b64.trim())
            .map_err(|_| KeyError::ExternalStoreError {
                backend,
                reason: "Google Cloud Secret Manager returned invalid base64 payload".to_owned(),
            })?;
        Ok(SecretBytes::new(decoded))
    }

    async fn health_check(&self) -> ExternalBackendHealth {
        let reachable = self
            .health_client
            .head(&self.config.endpoint)
            .send()
            .await
            .is_ok();
        ExternalBackendHealth {
            backend: self.backend(),
            label: self.backend().label().to_owned(),
            configured: true,
            healthy: reachable,
            message: Some(if reachable {
                "Google Cloud Secret Manager endpoint reachable.".to_owned()
            } else {
                "Unable to reach Google Cloud Secret Manager endpoint.".to_owned()
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// 3. Azure Key Vault (REST API 7.4)
// ---------------------------------------------------------------------------

/// Configuration for [`AzureKeyVaultStore`].
#[derive(Clone)]
pub struct AzureKeyVaultConfig {
    /// Default Azure Key Vault base URL (for example `https://my-vault.vault.azure.net`).
    pub default_vault_url: Option<String>,
    /// Optional custom endpoint override (for local mock testing).
    pub endpoint_override: Option<String>,
    /// Optional path to a file containing an Azure `OAuth2` bearer token.
    pub token_file: Option<PathBuf>,
    /// Optional direct Azure `OAuth2` bearer token (zeroized on drop).
    pub access_token: Option<Zeroizing<String>>,
    /// Optional IMDS token URL override.
    pub imds_token_url: Option<String>,
}

impl fmt::Debug for AzureKeyVaultConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AzureKeyVaultConfig")
            .field("default_vault_url", &self.default_vault_url)
            .field("endpoint_override", &self.endpoint_override)
            .field("has_token_file", &self.token_file.is_some())
            .field("has_access_token", &self.access_token.is_some())
            .finish_non_exhaustive()
    }
}

/// Azure Key Vault external secret store over `rustls`.
pub struct AzureKeyVaultStore {
    config: AzureKeyVaultConfig,
    client: reqwest::Client,
    health_client: reqwest::Client,
}

impl fmt::Debug for AzureKeyVaultStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AzureKeyVaultStore")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl AzureKeyVaultStore {
    /// Construct an [`AzureKeyVaultStore`] from explicit configuration.
    ///
    /// # Errors
    /// Returns [`KeyError::ExternalStoreError`] if the HTTP client cannot be initialized.
    pub fn new(config: AzureKeyVaultConfig) -> Result<Self> {
        Ok(Self {
            config,
            client: build_http_client(EXTERNAL_STORE_REQUEST_TIMEOUT)?,
            health_client: build_http_client(EXTERNAL_STORE_HEALTH_TIMEOUT)?,
        })
    }

    fn resolve_secret_url(&self, external_ref: &str) -> Result<String> {
        let backend = self.backend().as_str();
        let trimmed = external_ref.trim();
        if let Some(ref override_base) = self.config.endpoint_override {
            let base = override_base.trim_end_matches('/');
            let path = if let Some(rest) = trimmed.strip_prefix("https://") {
                rest.split_once('/')
                    .map_or("secrets/invalid", |(_, p)| p)
                    .to_owned()
            } else {
                let segs: Vec<&str> = trimmed.split('/').collect();
                match segs.as_slice() {
                    [name] | [_, name] => format!("secrets/{name}"),
                    [_, name, ver] => format!("secrets/{name}/{ver}"),
                    _ => {
                        return Err(KeyError::InvalidExternalRef {
                            backend,
                            reason: "invalid Azure Key Vault reference".to_owned(),
                        });
                    }
                }
            };
            return Ok(format!("{base}/{path}?api-version=7.4"));
        }

        if trimmed.starts_with("https://") {
            return Ok(format!("{trimmed}?api-version=7.4"));
        }

        let segs: Vec<&str> = trimmed.split('/').collect();
        match segs.as_slice() {
            [name] => {
                let base = self.config.default_vault_url.as_deref().ok_or_else(|| {
                    KeyError::InvalidExternalRef {
                        backend,
                        reason: "provide a full Azure Key Vault secret URL or configure UNBAK_AZURE_KEYVAULT_VAULT_URL".to_owned(),
                    }
                })?;
                Ok(format!(
                    "{}/secrets/{name}?api-version=7.4",
                    base.trim_end_matches('/')
                ))
            }
            [vault, name] => Ok(format!(
                "https://{vault}.vault.azure.net/secrets/{name}?api-version=7.4"
            )),
            [vault, name, ver] => Ok(format!(
                "https://{vault}.vault.azure.net/secrets/{name}/{ver}?api-version=7.4"
            )),
            _ => Err(KeyError::InvalidExternalRef {
                backend,
                reason: "invalid Azure Key Vault reference".to_owned(),
            }),
        }
    }

    async fn bearer_token(&self) -> Result<Zeroizing<String>> {
        let backend = self.backend().as_str();
        if let Some(ref path) = self.config.token_file {
            return read_secret_file(path, "reading Azure Key Vault token file");
        }
        if let Some(ref tok) = self.config.access_token {
            return Ok(tok.clone());
        }
        if let Some(ref imds_url) = self.config.imds_token_url {
            let resp = self
                .client
                .get(imds_url)
                .header("Metadata", "true")
                .send()
                .await
                .map_err(|_| KeyError::ExternalAccessDenied {
                    backend,
                    hint: "Unable to acquire Azure Managed Identity token; configure Azure Workload Identity or UNBAK_AZURE_KEYVAULT_TOKEN_FILE.".to_owned(),
                })?;
            if !resp.status().is_success() {
                return Err(KeyError::ExternalAccessDenied {
                    backend,
                    hint: "Azure IMDS denied token request; verify managed identity assignment."
                        .to_owned(),
                });
            }
            let body = read_bounded_body(resp, backend).await?;
            let mut parsed: MetadataTokenResponse =
                serde_json::from_slice(&body).map_err(|_| KeyError::ExternalStoreError {
                    backend,
                    reason: "unexpected token payload from Azure IMDS".to_owned(),
                })?;
            return Ok(Zeroizing::new(std::mem::take(&mut parsed.access_token)));
        }
        Err(KeyError::ExternalAccessDenied {
            backend,
            hint: "Configure Azure Workload Identity or UNBAK_AZURE_KEYVAULT_TOKEN_FILE."
                .to_owned(),
        })
    }
}

#[derive(Deserialize)]
struct AzureSecretBundleResponse {
    value: Option<String>,
}

impl Drop for AzureSecretBundleResponse {
    fn drop(&mut self) {
        if let Some(ref mut v) = self.value {
            v.zeroize();
        }
    }
}

#[async_trait]
impl ExternalSecretStore for AzureKeyVaultStore {
    fn backend(&self) -> SecretStorageBackend {
        SecretStorageBackend::AzureKeyVault
    }

    async fn resolve_secret(&self, external_ref: &str) -> Result<SecretBytes> {
        let backend = self.backend().as_str();
        validate_external_ref_syntax(self.backend(), external_ref)?;
        let url = self.resolve_secret_url(external_ref)?;
        let token = self.bearer_token().await?;

        let resp = self
            .client
            .get(&url)
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!("request to Azure Key Vault failed: {}", err.without_url()),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;

        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(KeyError::ExternalAccessDenied {
                backend,
                hint: "Grant the `Key Vault Secrets User` RBAC role (or `secrets/get` access policy) to the Unbak Azure identity.".to_owned(),
            });
        }
        if status.as_u16() == 404 {
            return Err(KeyError::ExternalSecretNotFound {
                backend,
                hint: "Verify the Azure Key Vault name, secret name, and optional version exist."
                    .to_owned(),
            });
        }
        if !status.is_success() {
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: format!("Azure Key Vault returned HTTP {}", status.as_u16()),
            });
        }

        let mut parsed: AzureSecretBundleResponse =
            serde_json::from_slice(&raw_body).map_err(|_| KeyError::ExternalStoreError {
                backend,
                reason: "Azure Key Vault returned an unexpected JSON response".to_owned(),
            })?;
        let value = parsed
            .value
            .take()
            .ok_or_else(|| KeyError::ExternalStoreError {
                backend,
                reason: "Azure Key Vault response is missing `value`".to_owned(),
            })?;
        Ok(SecretBytes::new(value.into_bytes()))
    }

    async fn health_check(&self) -> ExternalBackendHealth {
        let probe_url = self
            .config
            .endpoint_override
            .as_deref()
            .or(self.config.default_vault_url.as_deref());
        let Some(url) = probe_url else {
            return ExternalBackendHealth {
                backend: self.backend(),
                label: self.backend().label().to_owned(),
                configured: true,
                healthy: true,
                message: Some(
                    "Azure Key Vault configured (full vault URLs provided per secret reference)."
                        .to_owned(),
                ),
            };
        };
        let reachable = self.health_client.head(url).send().await.is_ok();
        ExternalBackendHealth {
            backend: self.backend(),
            label: self.backend().label().to_owned(),
            configured: true,
            healthy: reachable,
            message: Some(if reachable {
                "Azure Key Vault endpoint reachable.".to_owned()
            } else {
                "Unable to reach configured Azure Key Vault endpoint.".to_owned()
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// 4. HashiCorp Vault (KV v1 / KV v2 + Token or Kubernetes SA JWT Auth)
// ---------------------------------------------------------------------------

/// Authentication strategy for [`HashiCorpVaultStore`].
#[derive(Clone)]
pub enum HashiCorpVaultAuth {
    /// Static or sidecar-refreshed Vault token read from a mounted file.
    TokenFile(PathBuf),
    /// Direct Vault token (zeroized on drop).
    Token(Zeroizing<String>),
    /// Kubernetes `ServiceAccount` JWT authentication (`auth/<mount>/login`).
    Kubernetes {
        /// Vault Kubernetes auth mount path (default `"kubernetes"`).
        mount: String,
        /// Vault role name bound to the pod `ServiceAccount`.
        role: String,
        /// Path to the mounted `ServiceAccount` JWT (default `/var/run/secrets/kubernetes.io/serviceaccount/token`).
        jwt_path: PathBuf,
    },
}

impl fmt::Debug for HashiCorpVaultAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TokenFile(p) => f.debug_tuple("TokenFile").field(p).finish(),
            Self::Token(_) => f.write_str("Token(<redacted>)"),
            Self::Kubernetes {
                mount,
                role,
                jwt_path,
            } => f
                .debug_struct("Kubernetes")
                .field("mount", mount)
                .field("role", role)
                .field("jwt_path", jwt_path)
                .finish(),
        }
    }
}

/// Configuration for [`HashiCorpVaultStore`].
#[derive(Debug, Clone)]
pub struct HashiCorpVaultConfig {
    /// Vault server base address (for example `https://vault.internal:8200`).
    pub address: String,
    /// Optional Vault Enterprise namespace (`X-Vault-Namespace`).
    pub namespace: Option<String>,
    /// KV secrets engine version (`1` or `2`; defaults to `2`).
    pub kv_version: u8,
    /// Vault authentication method.
    pub auth: HashiCorpVaultAuth,
}

/// `HashiCorp` Vault external secret store over `rustls`.
pub struct HashiCorpVaultStore {
    config: HashiCorpVaultConfig,
    client: reqwest::Client,
    health_client: reqwest::Client,
}

impl fmt::Debug for HashiCorpVaultStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HashiCorpVaultStore")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl HashiCorpVaultStore {
    /// Construct a [`HashiCorpVaultStore`] from explicit configuration.
    ///
    /// # Errors
    /// Returns [`KeyError::ExternalStoreError`] if `address` is empty, `kv_version` is not 1 or 2,
    /// Kubernetes auth `mount`/`role` is invalid, or the HTTP client cannot be initialized.
    pub fn new(config: HashiCorpVaultConfig) -> Result<Self> {
        let backend = SecretStorageBackend::HashiCorpVault.as_str();
        if config.address.trim().is_empty() {
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: "Vault address must be non-empty".to_owned(),
            });
        }
        if config.kv_version != 1 && config.kv_version != 2 {
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: "Vault KV engine version must be 1 or 2".to_owned(),
            });
        }
        if let HashiCorpVaultAuth::Kubernetes {
            ref mount,
            ref role,
            ..
        } = config.auth
        {
            if role.trim().is_empty() {
                return Err(KeyError::ExternalStoreError {
                    backend,
                    reason: "Vault Kubernetes auth role must be non-empty".to_owned(),
                });
            }
            let trimmed_mount = mount.trim_matches('/');
            let mount_segments: Vec<&str> = trimmed_mount.split('/').collect();
            let valid_mount = !trimmed_mount.is_empty()
                && mount_segments.iter().all(|seg| {
                    !seg.is_empty()
                        && *seg != "."
                        && *seg != ".."
                        && seg
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
                });
            if !valid_mount {
                return Err(KeyError::ExternalStoreError {
                    backend,
                    reason: "Vault Kubernetes auth mount must be a valid path without `.` or `..` segments".to_owned(),
                });
            }
        }
        Ok(Self {
            config,
            client: build_http_client(EXTERNAL_STORE_REQUEST_TIMEOUT)?,
            health_client: build_http_client(EXTERNAL_STORE_HEALTH_TIMEOUT)?,
        })
    }

    async fn resolve_vault_token(&self) -> Result<Zeroizing<String>> {
        let backend = self.backend().as_str();
        match &self.config.auth {
            HashiCorpVaultAuth::TokenFile(path) => {
                read_secret_file(path, "reading HashiCorp Vault token file")
            }
            HashiCorpVaultAuth::Token(tok) => Ok(tok.clone()),
            HashiCorpVaultAuth::Kubernetes {
                mount,
                role,
                jwt_path,
            } => {
                let jwt = read_secret_file(jwt_path, "reading Kubernetes ServiceAccount JWT")?;
                let base = self.config.address.trim_end_matches('/');
                let login_url = format!("{base}/v1/auth/{}/login", mount.trim_matches('/'));
                let mut req = self.client.post(&login_url).json(&serde_json::json!({
                    "role": role,
                    "jwt": jwt.as_str(),
                }));
                if let Some(ref ns) = self.config.namespace {
                    req = req.header("X-Vault-Namespace", ns);
                }
                let resp = req
                    .send()
                    .await
                    .map_err(|err| KeyError::ExternalStoreError {
                        backend,
                        reason: format!(
                            "Vault Kubernetes auth login request failed: {}",
                            err.without_url()
                        ),
                    })?;
                let status = resp.status();
                let raw_body = read_bounded_body(resp, backend).await?;
                if status.as_u16() == 400 || status.as_u16() == 403 {
                    return Err(KeyError::ExternalAccessDenied {
                        backend,
                        hint: "Vault Kubernetes authentication failed; verify UNBAK_VAULT_K8S_ROLE and ServiceAccount binding.".to_owned(),
                    });
                }
                if !status.is_success() {
                    return Err(KeyError::ExternalStoreError {
                        backend,
                        reason: format!("Vault login returned HTTP {}", status.as_u16()),
                    });
                }
                let mut parsed: VaultLoginResponse =
                    serde_json::from_slice(&raw_body).map_err(|_| {
                        KeyError::ExternalStoreError {
                            backend,
                            reason: "Vault login returned an unexpected JSON response".to_owned(),
                        }
                    })?;
                let token = parsed
                    .auth
                    .take()
                    .map(|mut a| std::mem::take(&mut a.client_token))
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| KeyError::ExternalStoreError {
                        backend,
                        reason: "Vault login response is missing `auth.client_token`".to_owned(),
                    })?;
                Ok(Zeroizing::new(token))
            }
        }
    }

    fn build_secret_url(&self, path_part: &str) -> String {
        let base = self.config.address.trim_end_matches('/');
        let trimmed = path_part.trim_start_matches('/');
        if self.config.kv_version == 1 {
            return format!("{base}/v1/{trimmed}");
        }
        // KV v2: insert `/data/` after the mount segment unless the caller already included it.
        if let Some((mount, rest)) = trimmed.split_once('/') {
            if rest.starts_with("data/") {
                format!("{base}/v1/{trimmed}")
            } else {
                format!("{base}/v1/{mount}/data/{rest}")
            }
        } else {
            format!("{base}/v1/{trimmed}")
        }
    }
}

#[derive(Deserialize)]
struct VaultLoginResponse {
    auth: Option<VaultLoginAuth>,
}

#[derive(Deserialize)]
struct VaultLoginAuth {
    client_token: String,
}

impl Drop for VaultLoginAuth {
    fn drop(&mut self) {
        self.client_token.zeroize();
    }
}

#[async_trait]
impl ExternalSecretStore for HashiCorpVaultStore {
    fn backend(&self) -> SecretStorageBackend {
        SecretStorageBackend::HashiCorpVault
    }

    async fn resolve_secret(&self, external_ref: &str) -> Result<SecretBytes> {
        let backend = self.backend().as_str();
        validate_external_ref_syntax(self.backend(), external_ref)?;
        let (path_part, field_selector) = match external_ref.trim().split_once('#') {
            Some((p, f)) => (p, Some(f)),
            None => (external_ref.trim(), None),
        };
        let url = self.build_secret_url(path_part);
        let token = self.resolve_vault_token().await?;

        let mut req = self
            .client
            .get(&url)
            .header("X-Vault-Token", token.as_str());
        if let Some(ref ns) = self.config.namespace {
            req = req.header("X-Vault-Namespace", ns);
        }

        let resp = req
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!("request to HashiCorp Vault failed: {}", err.without_url()),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;

        if status.as_u16() == 403 {
            return Err(KeyError::ExternalAccessDenied {
                backend,
                hint: "Grant `capabilities = [\"read\"]` in the Vault policy for this KV path."
                    .to_owned(),
            });
        }
        if status.as_u16() == 404 {
            return Err(KeyError::ExternalSecretNotFound {
                backend,
                hint: "Verify the Vault KV mount, path, and KV engine version (v1 vs v2) match an existing secret.".to_owned(),
            });
        }
        if !status.is_success() {
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: format!("HashiCorp Vault returned HTTP {}", status.as_u16()),
            });
        }

        let parsed = ZeroizingJson(serde_json::from_slice(&raw_body).map_err(|_| {
            KeyError::ExternalStoreError {
                backend,
                reason: "HashiCorp Vault returned an unexpected JSON response".to_owned(),
            }
        })?);
        let data_obj = if self.config.kv_version == 2 {
            parsed
                .0
                .get("data")
                .and_then(|d| d.get("data"))
                .and_then(serde_json::Value::as_object)
        } else {
            parsed.0.get("data").and_then(serde_json::Value::as_object)
        }
        .ok_or_else(|| KeyError::ExternalStoreError {
            backend,
            reason: "HashiCorp Vault response is missing secret data object".to_owned(),
        })?;

        if let Some(field) = field_selector {
            let val = data_obj
                .get(field)
                .ok_or_else(|| KeyError::ExternalSecretNotFound {
                    backend,
                    hint: format!("Vault secret exists, but field `{field}` was not found."),
                })?;
            let bytes = match val {
                serde_json::Value::String(s) => s.as_bytes().to_vec(),
                other => serde_json::to_vec(other).map_err(|_| KeyError::ExternalStoreError {
                    backend,
                    reason: "failed to serialize Vault field value".to_owned(),
                })?,
            };
            return Ok(SecretBytes::new(bytes));
        }

        // If a single `value` string field exists, return it directly; otherwise serialize the
        // JSON credential object (compatible with Unbak structured connection credentials).
        if data_obj.len() == 1
            && let Some(serde_json::Value::String(single)) = data_obj.get("value")
        {
            return Ok(SecretBytes::new(single.as_bytes().to_vec()));
        }
        let encoded = serde_json::to_vec(data_obj).map_err(|_| KeyError::ExternalStoreError {
            backend,
            reason: "failed to encode Vault secret data".to_owned(),
        })?;
        Ok(SecretBytes::new(encoded))
    }

    async fn health_check(&self) -> ExternalBackendHealth {
        let health_url = format!(
            "{}/v1/sys/health?standbyok=true&perfstandbyok=true",
            self.config.address.trim_end_matches('/')
        );
        let resp = self.health_client.get(&health_url).send().await;
        let (healthy, message) = match resp {
            Ok(r) if r.status().is_success() || r.status().as_u16() == 429 => (
                true,
                format!("HashiCorp Vault healthy (KV v{}).", self.config.kv_version),
            ),
            Ok(r) if r.status().as_u16() == 503 => (
                false,
                "HashiCorp Vault is sealed; unseal Vault before resolving secrets.".to_owned(),
            ),
            Ok(r) => (
                false,
                format!(
                    "HashiCorp Vault health check returned HTTP {}.",
                    r.status().as_u16()
                ),
            ),
            Err(_) => (
                false,
                "Unable to reach configured HashiCorp Vault address.".to_owned(),
            ),
        };
        ExternalBackendHealth {
            backend: self.backend(),
            label: self.backend().label().to_owned(),
            configured: true,
            healthy,
            message: Some(message),
        }
    }
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/// Typed configuration bundle for constructing an [`ExternalSecretStoreRegistry`] from binary
/// entrypoints (`unbak-server` / `unbak-worker`) without reading environment variables in library
/// code.
#[derive(Debug, Default, Clone)]
pub struct ExternalSecretStoresConfig {
    /// Optional AWS Secrets Manager configuration.
    pub aws: Option<AwsSecretsManagerConfig>,
    /// Optional Google Cloud Secret Manager configuration.
    pub gcp: Option<GcpSecretManagerConfig>,
    /// Optional Azure Key Vault configuration.
    pub azure: Option<AzureKeyVaultConfig>,
    /// Optional `HashiCorp` Vault configuration.
    pub vault: Option<HashiCorpVaultConfig>,
}

/// Registry of configured [`ExternalSecretStore`] backends for `unbak-server` and `unbak-worker`.
#[derive(Default)]
pub struct ExternalSecretStoreRegistry {
    stores: BTreeMap<SecretStorageBackend, Arc<dyn ExternalSecretStore>>,
    health_cache: RwLock<Option<(Instant, Vec<ExternalBackendHealth>)>>,
}

impl fmt::Debug for ExternalSecretStoreRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let backends: Vec<&str> = self.stores.keys().map(|b| b.as_str()).collect();
        f.debug_struct("ExternalSecretStoreRegistry")
            .field("configured_backends", &backends)
            .finish_non_exhaustive()
    }
}

impl ExternalSecretStoreRegistry {
    /// Create an empty registry with no configured external secret stores.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Construct a registry from typed external secret store configurations.
    ///
    /// # Errors
    /// Returns [`KeyError`] if any explicitly configured backend fails validation or HTTP client
    /// initialization.
    pub fn from_config(config: ExternalSecretStoresConfig) -> Result<Self> {
        let mut registry = Self::new();
        if let Some(aws) = config.aws {
            registry.register(Arc::new(AwsSecretsManagerStore::new(aws)?));
        }
        if let Some(gcp) = config.gcp {
            registry.register(Arc::new(GcpSecretManagerStore::new(gcp)?));
        }
        if let Some(azure) = config.azure {
            registry.register(Arc::new(AzureKeyVaultStore::new(azure)?));
        }
        if let Some(vault) = config.vault {
            registry.register(Arc::new(HashiCorpVaultStore::new(vault)?));
        }
        Ok(registry)
    }

    /// Register an external secret store implementation in this registry.
    pub fn register(&mut self, store: Arc<dyn ExternalSecretStore>) {
        let backend = store.backend();
        if backend.is_external() {
            self.stores.insert(backend, store);
            if let Ok(mut guard) = self.health_cache.write() {
                *guard = None;
            }
        }
    }

    /// Look up the configured store for `backend`.
    #[must_use]
    pub fn get(&self, backend: SecretStorageBackend) -> Option<&Arc<dyn ExternalSecretStore>> {
        self.stores.get(&backend)
    }

    /// Returns `true` when `backend` is configured in this registry.
    #[must_use]
    pub fn is_configured(&self, backend: SecretStorageBackend) -> bool {
        self.stores.contains_key(&backend)
    }

    /// Returns `true` when no external secret store backends are configured.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.stores.is_empty()
    }

    /// Resolve a secret reference from `backend` into zeroizing [`SecretBytes`].
    ///
    /// # Errors
    /// Returns [`KeyError::InvalidExternalRef`], [`KeyError::ExternalBackendNotConfigured`],
    /// [`KeyError::ExternalAccessDenied`], [`KeyError::ExternalSecretNotFound`], or
    /// [`KeyError::ExternalStoreError`].
    pub async fn resolve_secret(
        &self,
        backend: SecretStorageBackend,
        external_ref: &str,
    ) -> Result<SecretBytes> {
        validate_external_ref_syntax(backend, external_ref)?;
        let store =
            self.stores
                .get(&backend)
                .ok_or_else(|| KeyError::ExternalBackendNotConfigured {
                    backend: backend.as_str(),
                    hint: backend.configuration_hint().to_owned(),
                })?;
        store.resolve_secret(external_ref).await
    }

    /// Validate reference syntax and read access for `backend` without returning plaintext.
    ///
    /// # Errors
    /// Returns [`KeyError`] if syntax is invalid, the backend is unconfigured, or read access fails.
    pub async fn validate_ref(
        &self,
        backend: SecretStorageBackend,
        external_ref: &str,
    ) -> Result<()> {
        validate_external_ref_syntax(backend, external_ref)?;
        let store =
            self.stores
                .get(&backend)
                .ok_or_else(|| KeyError::ExternalBackendNotConfigured {
                    backend: backend.as_str(),
                    hint: backend.configuration_hint().to_owned(),
                })?;
        store.validate_ref(external_ref).await
    }

    /// Return non-sensitive configuration and health status for all external backends.
    ///
    /// Results are cached for 30 seconds and configured backends are probed concurrently (each
    /// bounded by `EXTERNAL_STORE_HEALTH_TIMEOUT`) so `GET /api/keys/metadata` stays fast.
    pub async fn backend_statuses(&self) -> Vec<ExternalBackendHealth> {
        if let Ok(guard) = self.health_cache.read()
            && let Some((checked_at, ref cached)) = *guard
            && checked_at.elapsed() < HEALTH_CHECK_CACHE_TTL
        {
            return cached.clone();
        }

        let futures = SecretStorageBackend::ALL_EXTERNAL
            .into_iter()
            .map(|backend| {
                let store = self.stores.get(&backend).cloned();
                async move {
                    if let Some(store) = store {
                        store.health_check().await
                    } else {
                        ExternalBackendHealth {
                            backend,
                            label: backend.label().to_owned(),
                            configured: false,
                            healthy: false,
                            message: Some(backend.configuration_hint().to_owned()),
                        }
                    }
                }
            });
        let statuses = join_all(futures).await;
        if let Ok(mut guard) = self.health_cache.write() {
            *guard = Some((Instant::now(), statuses.clone()));
        }
        statuses
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    async fn spawn_mock_http_server(
        status_line: &'static str,
        body: String,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
            req
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn external_ref_syntax_validation_accepts_valid_and_rejects_malformed() {
        // AWS
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::AwsSecretsManager,
                "arn:aws:secretsmanager:us-east-1:482910384712:secret:prod/orders-db-x9K2a"
            )
            .is_ok()
        );
        assert!(
            validate_external_ref_syntax(SecretStorageBackend::AwsSecretsManager, "prod/orders-db")
                .is_ok()
        );
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::AwsSecretsManager,
                "arn:aws:s3:::bucket/key"
            )
            .is_err()
        );

        // GCP
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::GcpSecretManager,
                "projects/my-proj/secrets/pg-cred"
            )
            .is_ok()
        );
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::GcpSecretManager,
                "projects/my-proj/secrets/pg-cred/versions/3"
            )
            .is_ok()
        );
        assert!(
            validate_external_ref_syntax(SecretStorageBackend::GcpSecretManager, "my-proj/pg-cred")
                .is_err()
        );
        for traversal in [
            "projects/../secrets/pg-cred",
            "projects/./secrets/pg-cred",
            "projects/my-proj/secrets/..",
            "projects/my-proj/secrets/.",
            "projects/my-proj/secrets/pg-cred/versions/..",
            "projects/my-proj/secrets/pg-cred/versions/.",
        ] {
            assert!(
                validate_external_ref_syntax(SecretStorageBackend::GcpSecretManager, traversal)
                    .is_err(),
                "GCP path traversal ref must be rejected: {traversal}"
            );
        }

        // Azure
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::AzureKeyVault,
                "https://prod-vault.vault.azure.net/secrets/pg-cred"
            )
            .is_ok()
        );
        assert!(
            validate_external_ref_syntax(SecretStorageBackend::AzureKeyVault, "prod-vault/pg-cred")
                .is_ok()
        );
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::AzureKeyVault,
                "https://evil.example.com/secrets/pg-cred"
            )
            .is_err()
        );
        for bad_azure_vault in [
            "ab/pg-cred",
            "1vault/pg-cred",
            "-vault/pg-cred",
            "vault-/pg-cred",
            "bad--vault/pg-cred",
            "vault-name-exceeds-24-chars/pg-cred",
        ] {
            assert!(
                validate_external_ref_syntax(SecretStorageBackend::AzureKeyVault, bad_azure_vault)
                    .is_err(),
                "invalid Azure vault name must be rejected: {bad_azure_vault}"
            );
        }

        // Vault
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::HashiCorpVault,
                "secret/prod/orders-db#password"
            )
            .is_ok()
        );
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::HashiCorpVault,
                "secret/../etc/passwd"
            )
            .is_err()
        );

        // Internal rejects external_ref
        assert!(
            validate_external_ref_syntax(SecretStorageBackend::InternalEnvelope, "anything")
                .is_err()
        );
    }

    #[test]
    fn vault_kubernetes_auth_rejects_path_traversal_mount() {
        for bad_mount in ["", ".", "..", "../sys", "kubernetes/..", "k8s?x=1"] {
            let err = HashiCorpVaultStore::new(HashiCorpVaultConfig {
                address: "https://vault.example.test:8200".to_owned(),
                namespace: None,
                kv_version: 2,
                auth: HashiCorpVaultAuth::Kubernetes {
                    mount: bad_mount.to_owned(),
                    role: "unbak-server".to_owned(),
                    jwt_path: PathBuf::from("/var/run/secrets/kubernetes.io/serviceaccount/token"),
                },
            })
            .expect_err("invalid Vault K8s auth mount must be rejected");
            assert!(matches!(err, KeyError::ExternalStoreError { .. }));
        }
    }

    #[tokio::test]
    async fn aws_secrets_manager_resolves_secret_with_sigv4_and_redacts_403() {
        let payload = serde_json::json!({ "SecretString": "pg-prod-token-val" }).to_string();
        let (endpoint, req_handle) = spawn_mock_http_server("200 OK", payload).await;

        let store = AwsSecretsManagerStore::new(AwsSecretsManagerConfig {
            region: "us-east-1".to_owned(),
            endpoint: Some(endpoint),
            access_key_id: Some("AKIAEXAMPLE123456789".to_owned()),
            secret_access_key: Some(Zeroizing::new("synthetic-aws-signing-key".to_owned())),
            ..AwsSecretsManagerConfig::default()
        })
        .expect("aws store");

        let resolved = store
            .resolve_secret(
                "arn:aws:secretsmanager:us-east-1:482910384712:secret:prod/orders-db-x9K2a",
            )
            .await
            .expect("resolve aws secret");
        assert_eq!(resolved.expose_secret(), b"pg-prod-token-val");
        let raw_req = req_handle.await.expect("req");
        assert!(
            raw_req.contains("x-amz-target: secretsmanager.GetSecretValue")
                || raw_req.contains("X-Amz-Target: secretsmanager.GetSecretValue")
        );
        assert!(raw_req.contains("AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123456789/"));

        // 403 maps to redacted ExternalAccessDenied.
        let (deny_ep, _) = spawn_mock_http_server(
            "403 Forbidden",
            r#"{"__type":"AccessDeniedException","message":"denied"}"#.to_owned(),
        )
        .await;
        let deny_store = AwsSecretsManagerStore::new(AwsSecretsManagerConfig {
            region: "us-east-1".to_owned(),
            endpoint: Some(deny_ep),
            access_key_id: Some("AKIAEXAMPLE123456789".to_owned()),
            secret_access_key: Some(Zeroizing::new("synthetic-aws-signing-key".to_owned())),
            ..AwsSecretsManagerConfig::default()
        })
        .expect("deny store");
        let err = deny_store
            .resolve_secret("prod/orders-db")
            .await
            .expect_err("must deny");
        assert!(matches!(err, KeyError::ExternalAccessDenied { .. }));
    }

    #[tokio::test]
    async fn aws_secrets_manager_resolves_via_irsa_and_pod_identity() {
        // 1. IRSA (STS AssumeRoleWithWebIdentity)
        let jwt_path =
            std::env::temp_dir().join(format!("unbak-test-irsa-jwt-{}.txt", std::process::id()));
        std::fs::write(&jwt_path, "eyJhbGciOiJSUzI1NiJ9.synthetic.jwt").expect("write jwt");

        let sts_body = serde_json::json!({
            "AssumeRoleWithWebIdentityResponse": {
                "AssumeRoleWithWebIdentityResult": {
                    "Credentials": {
                        "AccessKeyId": "ASIAEXAMPLEIRSA12345",
                        "SecretAccessKey": "synthetic-irsa-secret-key",
                        "SessionToken": "synthetic-irsa-session-tok",
                        "Expiration": Timestamp::now().as_second() + 3600
                    }
                }
            }
        })
        .to_string();
        let (sts_ep, sts_req) = spawn_mock_http_server("200 OK", sts_body).await;
        let (sm_ep, sm_req) = spawn_mock_http_server(
            "200 OK",
            serde_json::json!({ "SecretString": "irsa-resolved-cred" }).to_string(),
        )
        .await;

        let irsa_store = AwsSecretsManagerStore::new(AwsSecretsManagerConfig {
            region: "us-east-1".to_owned(),
            endpoint: Some(sm_ep),
            role_arn: Some("arn:aws:iam::482910384712:role/unbak-secrets".to_owned()),
            web_identity_token_file: Some(jwt_path.clone()),
            sts_endpoint: Some(sts_ep),
            ..AwsSecretsManagerConfig::default()
        })
        .expect("irsa store");

        let irsa_val = irsa_store
            .resolve_secret("prod/orders-db")
            .await
            .expect("resolve via IRSA");
        assert_eq!(irsa_val.expose_secret(), b"irsa-resolved-cred");
        let raw_sts = sts_req.await.expect("sts req");
        assert!(raw_sts.contains("Action=AssumeRoleWithWebIdentity"));
        let raw_sm = sm_req.await.expect("sm req");
        assert!(raw_sm.contains("ASIAEXAMPLEIRSA12345"));
        assert!(
            raw_sm.contains("x-amz-security-token: synthetic-irsa-session-tok")
                || raw_sm.contains("X-Amz-Security-Token: synthetic-irsa-session-tok")
        );
        let _ = std::fs::remove_file(&jwt_path);

        // 2. EKS Pod Identity (AWS_CONTAINER_CREDENTIALS_FULL_URI)
        let pod_id_body = serde_json::json!({
            "AccessKeyId": "ASIAEXAMPLEPODID1234",
            "SecretAccessKey": "synthetic-podid-secret-key",
            "Token": "synthetic-podid-session-tok"
        })
        .to_string();
        let (pod_id_ep, _) = spawn_mock_http_server("200 OK", pod_id_body).await;
        let (sm_ep2, sm_req2) = spawn_mock_http_server(
            "200 OK",
            serde_json::json!({ "SecretString": "podid-resolved-cred" }).to_string(),
        )
        .await;

        let pod_id_store = AwsSecretsManagerStore::new(AwsSecretsManagerConfig {
            region: "us-east-1".to_owned(),
            endpoint: Some(sm_ep2),
            container_credentials_uri: Some(pod_id_ep),
            ..AwsSecretsManagerConfig::default()
        })
        .expect("pod id store");

        let pod_id_val = pod_id_store
            .resolve_secret("prod/orders-db")
            .await
            .expect("resolve via Pod Identity");
        assert_eq!(pod_id_val.expose_secret(), b"podid-resolved-cred");
        let raw_sm2 = sm_req2.await.expect("sm req 2");
        assert!(raw_sm2.contains("ASIAEXAMPLEPODID1234"));
    }

    #[tokio::test]
    async fn gcp_azure_and_vault_stores_resolve_into_secret_bytes() {
        // GCP
        let gcp_b64 = B64.encode(b"gcp-db-cred");
        let (gcp_ep, gcp_req) = spawn_mock_http_server(
            "200 OK",
            serde_json::json!({ "payload": { "data": gcp_b64 } }).to_string(),
        )
        .await;
        let gcp = GcpSecretManagerStore::new(GcpSecretManagerConfig {
            endpoint: gcp_ep,
            token_file: None,
            access_token: Some(Zeroizing::new("gcp-bearer-tok".to_owned())),
            metadata_token_url: None,
        })
        .expect("gcp store");
        let gcp_val = gcp
            .resolve_secret("projects/demo-proj/secrets/pg-cred")
            .await
            .expect("resolve gcp");
        assert_eq!(gcp_val.expose_secret(), b"gcp-db-cred");
        assert!(
            gcp_req
                .await
                .expect("req")
                .contains("/v1/projects/demo-proj/secrets/pg-cred/versions/latest:access")
        );

        // Azure
        let (az_ep, az_req) = spawn_mock_http_server(
            "200 OK",
            serde_json::json!({ "value": "azure-kv-cred" }).to_string(),
        )
        .await;
        let az = AzureKeyVaultStore::new(AzureKeyVaultConfig {
            default_vault_url: None,
            endpoint_override: Some(az_ep),
            token_file: None,
            access_token: Some(Zeroizing::new("azure-bearer-tok".to_owned())),
            imds_token_url: None,
        })
        .expect("azure store");
        let az_val = az
            .resolve_secret("https://prod-vault.vault.azure.net/secrets/pg-cred")
            .await
            .expect("resolve azure");
        assert_eq!(az_val.expose_secret(), b"azure-kv-cred");
        assert!(
            az_req
                .await
                .expect("req")
                .contains("/secrets/pg-cred?api-version=7.4")
        );

        // Vault KV v2 with field selector
        let (vault_ep, vault_req) = spawn_mock_http_server(
            "200 OK",
            serde_json::json!({ "data": { "data": { "username": "svc", "cred": "vault-kv2-val" } } })
                .to_string(),
        )
        .await;
        let vault = HashiCorpVaultStore::new(HashiCorpVaultConfig {
            address: vault_ep,
            namespace: Some("team-a".to_owned()),
            kv_version: 2,
            auth: HashiCorpVaultAuth::Token(Zeroizing::new("hvs.synthetic".to_owned())),
        })
        .expect("vault store");
        let vault_val = vault
            .resolve_secret("secret/prod/pg#cred")
            .await
            .expect("resolve vault");
        assert_eq!(vault_val.expose_secret(), b"vault-kv2-val");
        let raw_vault_req = vault_req.await.expect("req");
        assert!(raw_vault_req.contains("GET /v1/secret/data/prod/pg "));
    }

    #[tokio::test]
    async fn registry_reports_unconfigured_backends_and_delegates_validate_ref() {
        let registry = ExternalSecretStoreRegistry::new();
        let statuses = registry.backend_statuses().await;
        assert_eq!(statuses.len(), 4);
        assert!(statuses.iter().all(|s| !s.configured && !s.healthy));
        let err = registry
            .validate_ref(
                SecretStorageBackend::AwsSecretsManager,
                "arn:aws:secretsmanager:us-east-1:482910384712:secret:prod/orders-db-x9K2a",
            )
            .await
            .expect_err("unconfigured backend must error");
        assert!(matches!(err, KeyError::ExternalBackendNotConfigured { .. }));
    }
}
