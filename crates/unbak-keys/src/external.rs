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
use std::env;
use std::fmt;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, PoisonError, RwLock};
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use hmac::{Hmac, KeyInit, Mac};
use jiff::Timestamp;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::Instant;
use unbak_core::SecretBytes;
use zeroize::Zeroizing;

use crate::error::{KeyError, Result};

/// Maximum allowed length in bytes for an external secret reference pointer.
pub const MAX_EXTERNAL_REF_LEN: usize = 512;

/// Maximum response body size accepted from an external secret store (1 MiB).
const MAX_EXTERNAL_RESPONSE_BYTES: usize = 1024 * 1024;

/// Default HTTP request timeout for external secret resolution (10 seconds).
const EXTERNAL_STORE_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// Short HTTP request timeout for backend health checks (3 seconds).
const EXTERNAL_STORE_HEALTH_TIMEOUT: Duration = Duration::from_secs(3);

/// Maximum byte size for token files read from disk (64 KiB).
const MAX_TOKEN_FILE_BYTES: u64 = 64 * 1024;

/// Safety refresh margin subtracted from provider token TTLs (clamped to half the TTL for short leases).
const TOKEN_REFRESH_MARGIN: Duration = Duration::from_mins(1);

/// Conservative fallback TTL used when a provider omits token lifetime fields (effective 30s after margin).
const DEFAULT_TOKEN_TTL: Duration = Duration::from_mins(1);

/// Upper bound for cached provider token lifetimes (24 hours) to avoid Instant overflow and stale caches.
const MAX_TOKEN_CACHE_TTL: Duration = Duration::from_hours(24);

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
    #[serde(rename = "hashicorp_vault")]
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
                "Set UNBAK_AWS_SECRETS_REGION (or UNBAK_AWS_SECRETS_ENABLED=true with AWS_REGION) and AWS_ACCESS_KEY_ID plus AWS_SECRET_ACCESS_KEY (with optional AWS_SESSION_TOKEN)."
            }
            Self::GcpSecretManager => {
                "Set UNBAK_GCP_SECRETS_ENABLED=true (or UNBAK_GCP_SECRETS_TOKEN_FILE / Workload Identity)."
            }
            Self::AzureKeyVault => {
                "Set UNBAK_AZURE_KEYVAULT_VAULT_URL (or UNBAK_AZURE_KEYVAULT_ENABLED=true) with Azure Workload Identity or token file."
            }
            Self::HashiCorpVault => {
                "Set UNBAK_VAULT_ADDR (or UNBAK_VAULT_ENABLED=true with VAULT_ADDR) with UNBAK_VAULT_TOKEN_FILE, UNBAK_VAULT_TOKEN, VAULT_TOKEN, or UNBAK_VAULT_K8S_ROLE."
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
            reason: "GCP project, secret, and version segments may contain only alphanumeric characters, `-`, `_`, or `.` (and must not be `.` or `..`)".to_owned(),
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

    // Short form: <vault-name>/<secret-name>[/<version>] or <secret-name>[/<version>] when vault URL is configured.
    let segments: Vec<&str> = value.split('/').collect();
    match segments.as_slice() {
        [name] if is_valid_azure_secret_name(name) => Ok(()),
        [a, b] if is_valid_azure_secret_name(a) && is_valid_azure_secret_name(b) => Ok(()),
        [vault, name, ver]
            if is_valid_azure_secret_name(vault)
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
    !vault.is_empty()
        && vault.len() <= 24
        && !vault.starts_with('-')
        && !vault.ends_with('-')
        && vault.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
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
            reason: format!("failed to initialize rustls HTTP client: {err}"),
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
            reason: format!("failed reading response stream: {err}"),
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

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileFingerprint {
    modified: Option<SystemTime>,
    len: u64,
}

#[derive(Clone, Copy)]
enum TokenSource {
    Static,
    HttpCache(u64),
    FileCache(u64),
}

struct CachedTokenLease {
    token: Zeroizing<String>,
    source: TokenSource,
}

struct CachedTokenEntry {
    token: Zeroizing<String>,
    refresh_at: Instant,
    generation: u64,
}

#[derive(Default)]
struct TokenCacheState {
    entry: Option<CachedTokenEntry>,
    next_generation: u64,
}

/// Shared singleflight async cache for HTTP-acquired authentication tokens.
///
/// Uses a short-lived `RwLock` for cache hits (never held across `.await`) and a separate
/// async `Mutex` to coalesce concurrent cache misses into a single refresh request.
#[derive(Default)]
struct AsyncTokenCache {
    state: RwLock<TokenCacheState>,
    refresh_lock: AsyncMutex<()>,
}

impl AsyncTokenCache {
    fn new() -> Self {
        Self::default()
    }

    fn read_valid(&self, now: Instant) -> Option<CachedTokenLease> {
        let guard = self.state.read().unwrap_or_else(PoisonError::into_inner);
        guard.entry.as_ref().and_then(|entry| {
            if now < entry.refresh_at {
                Some(CachedTokenLease {
                    token: entry.token.clone(),
                    source: TokenSource::HttpCache(entry.generation),
                })
            } else {
                None
            }
        })
    }

    async fn get_or_refresh<F, Fut>(&self, fetch: F) -> Result<CachedTokenLease>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<(Zeroizing<String>, Option<Duration>)>>,
    {
        if let Some(lease) = self.read_valid(Instant::now()) {
            return Ok(lease);
        }

        let _refresh_guard = self.refresh_lock.lock().await;
        if let Some(lease) = self.read_valid(Instant::now()) {
            return Ok(lease);
        }

        let (token, raw_ttl) = fetch().await?;
        let effective_ttl = compute_cache_ttl(raw_ttl);
        let refresh_at = Instant::now().checked_add(effective_ttl);

        let mut guard = self.state.write().unwrap_or_else(PoisonError::into_inner);
        guard.next_generation = guard.next_generation.wrapping_add(1);
        let generation = guard.next_generation;
        if let Some(refresh_at) = refresh_at.filter(|_| !effective_ttl.is_zero()) {
            guard.entry = Some(CachedTokenEntry {
                token: token.clone(),
                refresh_at,
                generation,
            });
        } else {
            guard.entry = None;
        }
        drop(guard);

        Ok(CachedTokenLease {
            token,
            source: TokenSource::HttpCache(generation),
        })
    }

    fn invalidate(&self, generation: u64) {
        let mut guard = self.state.write().unwrap_or_else(PoisonError::into_inner);
        if guard
            .entry
            .as_ref()
            .is_some_and(|entry| entry.generation == generation)
        {
            guard.entry = None;
        }
    }
}

struct CachedFileTokenEntry {
    token: Zeroizing<String>,
    fingerprint: FileFingerprint,
    generation: u64,
}

#[derive(Default)]
struct TokenFileCacheState {
    entry: Option<CachedFileTokenEntry>,
    next_generation: u64,
}

/// Non-blocking singleflight cache for mounted token and JWT files keyed by `(mtime, size)`.
#[derive(Default)]
struct TokenFileCache {
    state: RwLock<TokenFileCacheState>,
    refresh_lock: AsyncMutex<()>,
}

impl TokenFileCache {
    fn new() -> Self {
        Self::default()
    }

    fn read_matching(&self, fp: FileFingerprint) -> Option<CachedTokenLease> {
        fp.modified?;
        let guard = self.state.read().unwrap_or_else(PoisonError::into_inner);
        guard.entry.as_ref().and_then(|entry| {
            if entry.fingerprint == fp {
                Some(CachedTokenLease {
                    token: entry.token.clone(),
                    source: TokenSource::FileCache(entry.generation),
                })
            } else {
                None
            }
        })
    }

    async fn read_or_cached(&self, path: &Path, context: &'static str) -> Result<CachedTokenLease> {
        let stat_path = path.to_path_buf();
        let current_fp = tokio::task::spawn_blocking(move || stat_secret_file(&stat_path, context))
            .await
            .map_err(|_| KeyError::Io {
                context,
                source: std::io::Error::other("blocking token file stat task failed"),
            })??;

        if let Some(lease) = self.read_matching(current_fp) {
            return Ok(lease);
        }

        let _refresh_guard = self.refresh_lock.lock().await;
        if let Some(lease) = self.read_matching(current_fp) {
            return Ok(lease);
        }

        let read_path = path.to_path_buf();
        let (token, actual_fp) =
            tokio::task::spawn_blocking(move || read_secret_file_blocking(&read_path, context))
                .await
                .map_err(|_| KeyError::Io {
                    context,
                    source: std::io::Error::other("blocking token file read task failed"),
                })??;

        let mut guard = self.state.write().unwrap_or_else(PoisonError::into_inner);
        guard.next_generation = guard.next_generation.wrapping_add(1);
        let generation = guard.next_generation;
        if actual_fp.modified.is_some() {
            guard.entry = Some(CachedFileTokenEntry {
                token: token.clone(),
                fingerprint: actual_fp,
                generation,
            });
        } else {
            guard.entry = None;
        }
        drop(guard);

        Ok(CachedTokenLease {
            token,
            source: TokenSource::FileCache(generation),
        })
    }

    fn invalidate(&self, generation: u64) {
        let mut guard = self.state.write().unwrap_or_else(PoisonError::into_inner);
        if guard
            .entry
            .as_ref()
            .is_some_and(|entry| entry.generation == generation)
        {
            guard.entry = None;
        }
    }
}

/// Combined HTTP and file token caches owned by each external secret store.
#[derive(Default)]
struct StoreTokenCaches {
    http: AsyncTokenCache,
    file: TokenFileCache,
}

impl StoreTokenCaches {
    fn new() -> Self {
        Self {
            http: AsyncTokenCache::new(),
            file: TokenFileCache::new(),
        }
    }

    fn invalidate(&self, source: TokenSource) {
        match source {
            TokenSource::Static => {}
            TokenSource::HttpCache(gen_id) => self.http.invalidate(gen_id),
            TokenSource::FileCache(gen_id) => self.file.invalidate(gen_id),
        }
    }
}

fn compute_cache_ttl(raw_ttl: Option<Duration>) -> Duration {
    let ttl = raw_ttl
        .unwrap_or(DEFAULT_TOKEN_TTL)
        .min(MAX_TOKEN_CACHE_TTL);
    if ttl.is_zero() {
        return Duration::ZERO;
    }
    let margin = TOKEN_REFRESH_MARGIN.min(ttl / 2);
    ttl.saturating_sub(margin)
}

fn deserialize_optional_u64_from_int_or_str<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<u64>, D::Error>
where
    D: Deserializer<'de>,
{
    struct OptU64Visitor;

    impl<'de> serde::de::Visitor<'de> for OptU64Visitor {
        type Value = Option<u64>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("an optional non-negative integer or numeric string")
        }

        fn visit_none<E>(self) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_some<D2>(self, deserializer: D2) -> std::result::Result<Self::Value, D2::Error>
        where
            D2: Deserializer<'de>,
        {
            deserializer.deserialize_any(self)
        }

        fn visit_u64<E>(self, value: u64) -> std::result::Result<Self::Value, E> {
            Ok(Some(value))
        }

        fn visit_i64<E>(self, value: i64) -> std::result::Result<Self::Value, E> {
            Ok(u64::try_from(value).ok())
        }

        fn visit_str<E>(self, value: &str) -> std::result::Result<Self::Value, E> {
            Ok(value.trim().parse::<u64>().ok())
        }
    }

    deserializer.deserialize_any(OptU64Visitor)
}

fn stat_secret_file(path: &Path, context: &'static str) -> Result<FileFingerprint> {
    let meta = std::fs::metadata(path).map_err(|source| KeyError::Io { context, source })?;
    Ok(FileFingerprint {
        modified: meta.modified().ok(),
        len: meta.len(),
    })
}

fn read_secret_file_blocking(
    path: &Path,
    context: &'static str,
) -> Result<(Zeroizing<String>, FileFingerprint)> {
    let file = File::open(path).map_err(|source| KeyError::Io { context, source })?;
    let meta = file
        .metadata()
        .map_err(|source| KeyError::Io { context, source })?;
    let fingerprint = FileFingerprint {
        modified: meta.modified().ok(),
        len: meta.len(),
    };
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
    Ok((trimmed, fingerprint))
}

fn read_env_opt(name: &str) -> Option<String> {
    // External secret store configuration reads standard cloud/Vault operator environment variables.
    #[expect(clippy::disallowed_methods)]
    env::var(name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

// ---------------------------------------------------------------------------
// 1. AWS Secrets Manager (SigV4 + GetSecretValue)
// ---------------------------------------------------------------------------

/// Configuration for [`AwsSecretsManagerStore`].
#[derive(Clone)]
pub struct AwsSecretsManagerConfig {
    /// AWS region (for example `us-east-1`).
    pub region: String,
    /// Optional custom endpoint URL (for VPC endpoints or local mock tests).
    pub endpoint: Option<String>,
    /// AWS access key ID.
    pub access_key_id: Option<String>,
    /// AWS secret access key (zeroized on drop).
    pub secret_access_key: Option<Zeroizing<String>>,
    /// Optional AWS session token for STS / IRSA / Pod Identity credentials.
    pub session_token: Option<Zeroizing<String>>,
}

impl fmt::Debug for AwsSecretsManagerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AwsSecretsManagerConfig")
            .field("region", &self.region)
            .field("endpoint", &self.endpoint)
            .field("has_credentials", &self.access_key_id.is_some())
            .field("has_session_token", &self.session_token.is_some())
            .finish_non_exhaustive()
    }
}

/// AWS Secrets Manager external secret store using pure-Rust `SigV4` (`HMAC-SHA256`) over `rustls`.
pub struct AwsSecretsManagerStore {
    config: AwsSecretsManagerConfig,
    client: reqwest::Client,
    health_client: reqwest::Client,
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
        })
    }

    /// Construct from environment variables when `UNBAK_AWS_SECRETS_REGION` or `AWS_REGION` (with
    /// `UNBAK_AWS_SECRETS_ENABLED=true` or `UNBAK_AWS_SECRETS_REGION` set) is present.
    ///
    /// # Errors
    /// Returns [`KeyError`] if configuration is present but invalid.
    pub fn from_env() -> Result<Option<Self>> {
        let explicit_region = read_env_opt("UNBAK_AWS_SECRETS_REGION");
        let enabled_flag = read_env_opt("UNBAK_AWS_SECRETS_ENABLED")
            .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
        let region = explicit_region.or_else(|| {
            if enabled_flag {
                read_env_opt("AWS_REGION").or_else(|| read_env_opt("AWS_DEFAULT_REGION"))
            } else {
                None
            }
        });
        let Some(region) = region else {
            return Ok(None);
        };
        let endpoint = read_env_opt("UNBAK_AWS_SECRETS_ENDPOINT");
        let access_key_id = read_env_opt("AWS_ACCESS_KEY_ID");
        let secret_access_key = read_env_opt("AWS_SECRET_ACCESS_KEY").map(Zeroizing::new);
        let session_token = read_env_opt("AWS_SESSION_TOKEN").map(Zeroizing::new);

        Self::new(AwsSecretsManagerConfig {
            region,
            endpoint,
            access_key_id,
            secret_access_key,
            session_token,
        })
        .map(Some)
    }

    fn endpoint_url(&self) -> String {
        self.config.endpoint.clone().unwrap_or_else(|| {
            format!(
                "https://secretsmanager.{}.amazonaws.com/",
                self.config.region
            )
        })
    }

    fn credentials(&self) -> Result<(&str, &str, Option<&str>)> {
        let access = self.config.access_key_id.as_deref().ok_or_else(|| {
            KeyError::ExternalAccessDenied {
                backend: SecretStorageBackend::AwsSecretsManager.as_str(),
                hint: "AWS credentials are not configured; set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (plus optional AWS_SESSION_TOKEN for STS). Native EKS Pod Identity/IRSA web-identity token exchange is not yet implemented.".to_owned(),
            }
        })?;
        let secret = self
            .config
            .secret_access_key
            .as_deref()
            .map(String::as_str)
            .ok_or_else(|| KeyError::ExternalAccessDenied {
                backend: SecretStorageBackend::AwsSecretsManager.as_str(),
                hint: "AWS_SECRET_ACCESS_KEY is missing; set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (plus optional AWS_SESSION_TOKEN for STS).".to_owned(),
            })?;
        Ok((
            access,
            secret,
            self.config.session_token.as_deref().map(String::as_str),
        ))
    }
}

#[derive(Deserialize)]
struct AwsGetSecretValueResponse {
    #[serde(rename = "SecretString")]
    secret_string: Option<String>,
    #[serde(rename = "SecretBinary")]
    secret_binary: Option<String>,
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
        let (access_key, secret_key, session_token) = self.credentials()?;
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
            access_key,
            secret_key,
            session_token,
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
        if let Some(tok) = session_token {
            req = req.header("X-Amz-Security-Token", tok);
        }

        let resp = req
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!("request to AWS Secrets Manager failed: {err}"),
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
        if let Some(secret_b64) = parsed.secret_binary.take() {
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
        let configured_creds = self.credentials().is_ok();
        if !configured_creds {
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
    token_caches: StoreTokenCaches,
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
            token_caches: StoreTokenCaches::new(),
        })
    }

    /// Construct from environment variables when `UNBAK_GCP_SECRETS_ENABLED=true`,
    /// `UNBAK_GCP_SECRETS_TOKEN_FILE`, `UNBAK_GCP_SECRETS_ACCESS_TOKEN`, or
    /// `UNBAK_GCP_SECRETS_ENDPOINT` is set.
    ///
    /// # Errors
    /// Returns [`KeyError`] if client initialization fails.
    pub fn from_env() -> Result<Option<Self>> {
        let enabled = read_env_opt("UNBAK_GCP_SECRETS_ENABLED")
            .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
        let token_file = read_env_opt("UNBAK_GCP_SECRETS_TOKEN_FILE").map(PathBuf::from);
        let access_token = read_env_opt("UNBAK_GCP_SECRETS_ACCESS_TOKEN").map(Zeroizing::new);
        let endpoint = read_env_opt("UNBAK_GCP_SECRETS_ENDPOINT");
        if !enabled && token_file.is_none() && access_token.is_none() && endpoint.is_none() {
            return Ok(None);
        }
        let metadata_token_url = read_env_opt("UNBAK_GCP_METADATA_URL").or_else(|| {
            Some(
                "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"
                    .to_owned(),
            )
        });
        Self::new(GcpSecretManagerConfig {
            endpoint: endpoint.unwrap_or_else(|| "https://secretmanager.googleapis.com".to_owned()),
            token_file,
            access_token,
            metadata_token_url,
        })
        .map(Some)
    }

    async fn bearer_token(&self) -> Result<CachedTokenLease> {
        let backend = self.backend().as_str();
        if let Some(ref path) = self.config.token_file {
            return self
                .token_caches
                .file
                .read_or_cached(path, "reading GCP Secret Manager token file")
                .await;
        }
        if let Some(ref tok) = self.config.access_token {
            return Ok(CachedTokenLease {
                token: tok.clone(),
                source: TokenSource::Static,
            });
        }
        if let Some(ref meta_url) = self.config.metadata_token_url {
            return self
                .token_caches
                .http
                .get_or_refresh(|| async {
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
                    let parsed: MetadataTokenResponse =
                        serde_json::from_slice(&body).map_err(|_| KeyError::ExternalStoreError {
                            backend,
                            reason: "unexpected token payload from GCP metadata server".to_owned(),
                        })?;
                    if parsed.access_token.trim().is_empty() {
                        return Err(KeyError::ExternalStoreError {
                            backend,
                            reason: "GCP metadata server returned an empty access token".to_owned(),
                        });
                    }
                    Ok((
                        Zeroizing::new(parsed.access_token),
                        parsed.expires_in.map(Duration::from_secs),
                    ))
                })
                .await;
        }
        Err(KeyError::ExternalAccessDenied {
            backend,
            hint: "Configure GCP Workload Identity or UNBAK_GCP_SECRETS_TOKEN_FILE.".to_owned(),
        })
    }

    async fn fetch_secret_response(
        &self,
        url: &str,
        token: &Zeroizing<String>,
    ) -> Result<(reqwest::StatusCode, Zeroizing<Vec<u8>>)> {
        let backend = self.backend().as_str();
        let resp = self
            .client
            .get(url)
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!("request to Google Cloud Secret Manager failed: {err}"),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;
        Ok((status, raw_body))
    }
}

#[derive(Deserialize)]
struct MetadataTokenResponse {
    access_token: String,
    #[serde(default, deserialize_with = "deserialize_optional_u64_from_int_or_str")]
    expires_in: Option<u64>,
}

#[derive(Deserialize)]
struct GcpAccessSecretVersionResponse {
    payload: Option<GcpSecretPayload>,
}

#[derive(Deserialize)]
struct GcpSecretPayload {
    data: Option<String>,
}

#[async_trait]
impl ExternalSecretStore for GcpSecretManagerStore {
    fn backend(&self) -> SecretStorageBackend {
        SecretStorageBackend::GcpSecretManager
    }

    async fn resolve_secret(&self, external_ref: &str) -> Result<SecretBytes> {
        let backend = self.backend().as_str();
        validate_external_ref_syntax(self.backend(), external_ref)?;
        let trimmed = external_ref.trim();
        let resource = if trimmed.contains("/versions/") {
            trimmed.to_owned()
        } else {
            format!("{trimmed}/versions/latest")
        };
        let base = self.config.endpoint.trim_end_matches('/');
        let url = format!("{base}/v1/{resource}:access");

        let mut lease = self.bearer_token().await?;
        let (mut status, mut raw_body) = self.fetch_secret_response(&url, &lease.token).await?;
        if status.as_u16() == 401 && !matches!(lease.source, TokenSource::Static) {
            self.token_caches.invalidate(lease.source);
            lease = self.bearer_token().await?;
            (status, raw_body) = self.fetch_secret_response(&url, &lease.token).await?;
        }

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
        let data_b64 = parsed.payload.take().and_then(|p| p.data).ok_or_else(|| {
            KeyError::ExternalStoreError {
                backend,
                reason: "Google Cloud Secret Manager response is missing `payload.data`".to_owned(),
            }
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
    token_caches: StoreTokenCaches,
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
            token_caches: StoreTokenCaches::new(),
        })
    }

    /// Construct from environment variables when `UNBAK_AZURE_KEYVAULT_ENABLED=true`,
    /// `UNBAK_AZURE_KEYVAULT_VAULT_URL`, `UNBAK_AZURE_KEYVAULT_ENDPOINT`, or
    /// `UNBAK_AZURE_KEYVAULT_TOKEN_FILE` is set.
    ///
    /// # Errors
    /// Returns [`KeyError`] if client initialization fails.
    pub fn from_env() -> Result<Option<Self>> {
        let enabled = read_env_opt("UNBAK_AZURE_KEYVAULT_ENABLED")
            .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
        let default_vault_url = read_env_opt("UNBAK_AZURE_KEYVAULT_VAULT_URL");
        let endpoint_override = read_env_opt("UNBAK_AZURE_KEYVAULT_ENDPOINT");
        let token_file = read_env_opt("UNBAK_AZURE_KEYVAULT_TOKEN_FILE").map(PathBuf::from);
        let access_token = read_env_opt("UNBAK_AZURE_KEYVAULT_ACCESS_TOKEN").map(Zeroizing::new);
        if !enabled
            && default_vault_url.is_none()
            && endpoint_override.is_none()
            && token_file.is_none()
            && access_token.is_none()
        {
            return Ok(None);
        }
        let imds_token_url = read_env_opt("UNBAK_AZURE_IMDS_URL").or_else(|| {
            Some(
                "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://vault.azure.net"
                    .to_owned(),
            )
        });
        Self::new(AzureKeyVaultConfig {
            default_vault_url,
            endpoint_override,
            token_file,
            access_token,
            imds_token_url,
        })
        .map(Some)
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

    async fn bearer_token(&self) -> Result<CachedTokenLease> {
        let backend = self.backend().as_str();
        if let Some(ref path) = self.config.token_file {
            return self
                .token_caches
                .file
                .read_or_cached(path, "reading Azure Key Vault token file")
                .await;
        }
        if let Some(ref tok) = self.config.access_token {
            return Ok(CachedTokenLease {
                token: tok.clone(),
                source: TokenSource::Static,
            });
        }
        if let Some(ref imds_url) = self.config.imds_token_url {
            return self
                .token_caches
                .http
                .get_or_refresh(|| async {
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
                    let parsed: MetadataTokenResponse =
                        serde_json::from_slice(&body).map_err(|_| KeyError::ExternalStoreError {
                            backend,
                            reason: "unexpected token payload from Azure IMDS".to_owned(),
                        })?;
                    if parsed.access_token.trim().is_empty() {
                        return Err(KeyError::ExternalStoreError {
                            backend,
                            reason: "Azure IMDS returned an empty access token".to_owned(),
                        });
                    }
                    Ok((
                        Zeroizing::new(parsed.access_token),
                        parsed.expires_in.map(Duration::from_secs),
                    ))
                })
                .await;
        }
        Err(KeyError::ExternalAccessDenied {
            backend,
            hint: "Configure Azure Workload Identity or UNBAK_AZURE_KEYVAULT_TOKEN_FILE."
                .to_owned(),
        })
    }

    async fn fetch_secret_response(
        &self,
        url: &str,
        token: &Zeroizing<String>,
    ) -> Result<(reqwest::StatusCode, Zeroizing<Vec<u8>>)> {
        let backend = self.backend().as_str();
        let resp = self
            .client
            .get(url)
            .bearer_auth(token.as_str())
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!("request to Azure Key Vault failed: {err}"),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;
        Ok((status, raw_body))
    }
}

#[derive(Deserialize)]
struct AzureSecretBundleResponse {
    value: Option<String>,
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

        let mut lease = self.bearer_token().await?;
        let (mut status, mut raw_body) = self.fetch_secret_response(&url, &lease.token).await?;
        if status.as_u16() == 401 && !matches!(lease.source, TokenSource::Static) {
            self.token_caches.invalidate(lease.source);
            lease = self.bearer_token().await?;
            (status, raw_body) = self.fetch_secret_response(&url, &lease.token).await?;
        }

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
    token_caches: StoreTokenCaches,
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
    /// or the HTTP client cannot be initialized.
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
        Ok(Self {
            config,
            client: build_http_client(EXTERNAL_STORE_REQUEST_TIMEOUT)?,
            health_client: build_http_client(EXTERNAL_STORE_HEALTH_TIMEOUT)?,
            token_caches: StoreTokenCaches::new(),
        })
    }

    /// Construct from environment variables when `UNBAK_VAULT_ADDR` is set, or when
    /// `UNBAK_VAULT_ENABLED=true` (or `1`) is set alongside `VAULT_ADDR`.
    ///
    /// Ambient `VAULT_ADDR` is ignored unless `UNBAK_VAULT_ENABLED` is explicitly enabled so
    /// developer workstations and CI hosts exporting `VAULT_ADDR` for unrelated tools do not
    /// fail startup.
    ///
    /// # Errors
    /// Returns [`KeyError`] if Vault address is configured without valid auth or client init fails.
    pub fn from_env() -> Result<Option<Self>> {
        Self::from_env_with(read_env_opt)
    }

    fn from_env_with(get: impl Fn(&str) -> Option<String>) -> Result<Option<Self>> {
        let explicit_addr = get("UNBAK_VAULT_ADDR");
        let enabled_flag =
            get("UNBAK_VAULT_ENABLED").is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1");
        let Some((address, addr_env_var)) = explicit_addr
            .map(|addr| (addr, "UNBAK_VAULT_ADDR"))
            .or_else(|| {
                if enabled_flag {
                    get("VAULT_ADDR").map(|addr| (addr, "VAULT_ADDR"))
                } else {
                    None
                }
            })
        else {
            return Ok(None);
        };
        let namespace = get("UNBAK_VAULT_NAMESPACE").or_else(|| get("VAULT_NAMESPACE"));
        let kv_version = match get("UNBAK_VAULT_KV_VERSION").as_deref() {
            Some("1") => 1,
            _ => 2,
        };
        let auth = if let Some(role) = get("UNBAK_VAULT_K8S_ROLE") {
            let mount = get("UNBAK_VAULT_K8S_MOUNT").unwrap_or_else(|| "kubernetes".to_owned());
            let jwt_path = get("UNBAK_VAULT_K8S_JWT_PATH").map_or_else(
                || PathBuf::from("/var/run/secrets/kubernetes.io/serviceaccount/token"),
                PathBuf::from,
            );
            HashiCorpVaultAuth::Kubernetes {
                mount,
                role,
                jwt_path,
            }
        } else if let Some(token_file) = get("UNBAK_VAULT_TOKEN_FILE") {
            HashiCorpVaultAuth::TokenFile(PathBuf::from(token_file))
        } else if let Some(token) = get("UNBAK_VAULT_TOKEN").or_else(|| get("VAULT_TOKEN")) {
            HashiCorpVaultAuth::Token(Zeroizing::new(token))
        } else {
            return Err(KeyError::ExternalBackendNotConfigured {
                backend: SecretStorageBackend::HashiCorpVault.as_str(),
                hint: format!(
                    "{addr_env_var} is set but no HashiCorp Vault auth is configured; set UNBAK_VAULT_TOKEN_FILE, UNBAK_VAULT_TOKEN, VAULT_TOKEN, or UNBAK_VAULT_K8S_ROLE."
                ),
            });
        };

        Self::new(HashiCorpVaultConfig {
            address,
            namespace,
            kv_version,
            auth,
        })
        .map(Some)
    }

    async fn resolve_vault_token(&self) -> Result<CachedTokenLease> {
        match &self.config.auth {
            HashiCorpVaultAuth::TokenFile(path) => {
                self.token_caches
                    .file
                    .read_or_cached(path, "reading HashiCorp Vault token file")
                    .await
            }
            HashiCorpVaultAuth::Token(tok) => Ok(CachedTokenLease {
                token: tok.clone(),
                source: TokenSource::Static,
            }),
            HashiCorpVaultAuth::Kubernetes {
                mount,
                role,
                jwt_path,
            } => {
                self.token_caches
                    .http
                    .get_or_refresh(|| self.login_kubernetes(mount, role, jwt_path))
                    .await
            }
        }
    }

    async fn login_kubernetes(
        &self,
        mount: &str,
        role: &str,
        jwt_path: &Path,
    ) -> Result<(Zeroizing<String>, Option<Duration>)> {
        let backend = self.backend().as_str();
        let jwt_lease = self
            .token_caches
            .file
            .read_or_cached(jwt_path, "reading Kubernetes ServiceAccount JWT")
            .await?;
        let mount_trimmed = mount.trim_matches('/');
        if mount_trimmed.is_empty()
            || mount_trimmed.split('/').any(|seg| {
                seg.is_empty()
                    || seg == "."
                    || seg == ".."
                    || !seg
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
            })
        {
            return Err(KeyError::InvalidExternalRef {
                backend,
                reason: "Vault Kubernetes auth mount path contains invalid or traversal segments"
                    .to_owned(),
            });
        }
        let base = self.config.address.trim_end_matches('/');
        let login_url = format!("{base}/v1/auth/{mount_trimmed}/login");
        let mut req = self.client.post(&login_url).json(&serde_json::json!({
            "role": role,
            "jwt": jwt_lease.token.as_str(),
        }));
        if let Some(ref ns) = self.config.namespace {
            req = req.header("X-Vault-Namespace", ns);
        }
        let resp = req
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!("Vault Kubernetes auth login request failed: {err}"),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;
        if status.as_u16() == 400 || status.as_u16() == 403 {
            self.token_caches.invalidate(jwt_lease.source);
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
        let parsed: VaultLoginResponse =
            serde_json::from_slice(&raw_body).map_err(|_| KeyError::ExternalStoreError {
                backend,
                reason: "Vault login returned an unexpected JSON response".to_owned(),
            })?;
        let auth = parsed.auth.ok_or_else(|| KeyError::ExternalStoreError {
            backend,
            reason: "Vault login response is missing `auth.client_token`".to_owned(),
        })?;
        if auth.client_token.is_empty() {
            return Err(KeyError::ExternalStoreError {
                backend,
                reason: "Vault login response is missing `auth.client_token`".to_owned(),
            });
        }
        Ok((
            Zeroizing::new(auth.client_token),
            auth.lease_duration.map(Duration::from_secs),
        ))
    }

    async fn fetch_secret_response(
        &self,
        url: &str,
        token: &Zeroizing<String>,
    ) -> Result<(reqwest::StatusCode, Zeroizing<Vec<u8>>)> {
        let backend = self.backend().as_str();
        let mut req = self.client.get(url).header("X-Vault-Token", token.as_str());
        if let Some(ref ns) = self.config.namespace {
            req = req.header("X-Vault-Namespace", ns);
        }
        let resp = req
            .send()
            .await
            .map_err(|err| KeyError::ExternalStoreError {
                backend,
                reason: format!("request to HashiCorp Vault failed: {err}"),
            })?;
        let status = resp.status();
        let raw_body = read_bounded_body(resp, backend).await?;
        Ok((status, raw_body))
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
    #[serde(default, deserialize_with = "deserialize_optional_u64_from_int_or_str")]
    lease_duration: Option<u64>,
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

        let mut lease = self.resolve_vault_token().await?;
        let (mut status, mut raw_body) = self.fetch_secret_response(&url, &lease.token).await?;
        if status.as_u16() == 403 && !matches!(lease.source, TokenSource::Static) {
            self.token_caches.invalidate(lease.source);
            lease = self.resolve_vault_token().await?;
            (status, raw_body) = self.fetch_secret_response(&url, &lease.token).await?;
        }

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

        let parsed: serde_json::Value =
            serde_json::from_slice(&raw_body).map_err(|_| KeyError::ExternalStoreError {
                backend,
                reason: "HashiCorp Vault returned an unexpected JSON response".to_owned(),
            })?;
        let data_obj = if self.config.kv_version == 2 {
            parsed
                .get("data")
                .and_then(|d| d.get("data"))
                .and_then(serde_json::Value::as_object)
        } else {
            parsed.get("data").and_then(serde_json::Value::as_object)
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

/// Registry of configured [`ExternalSecretStore`] backends for `unbak-server` and `unbak-worker`.
#[derive(Default)]
pub struct ExternalSecretStoreRegistry {
    stores: BTreeMap<SecretStorageBackend, Arc<dyn ExternalSecretStore>>,
}

impl fmt::Debug for ExternalSecretStoreRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let backends: Vec<&str> = self.stores.keys().map(|b| b.as_str()).collect();
        f.debug_struct("ExternalSecretStoreRegistry")
            .field("configured_backends", &backends)
            .finish()
    }
}

impl ExternalSecretStoreRegistry {
    /// Create an empty registry with no configured external secret stores.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Load all external secret store backends configured via environment variables.
    ///
    /// Backends whose environment variables are unset are simply omitted; invalid configuration for
    /// an explicitly enabled backend returns an error.
    ///
    /// # Errors
    /// Returns [`KeyError`] if an explicitly configured backend fails initialization.
    pub fn from_env() -> Result<Self> {
        let mut registry = Self::new();
        if let Some(aws) = AwsSecretsManagerStore::from_env()? {
            registry.register(Arc::new(aws));
        }
        if let Some(gcp) = GcpSecretManagerStore::from_env()? {
            registry.register(Arc::new(gcp));
        }
        if let Some(azure) = AzureKeyVaultStore::from_env()? {
            registry.register(Arc::new(azure));
        }
        if let Some(vault) = HashiCorpVaultStore::from_env()? {
            registry.register(Arc::new(vault));
        }
        Ok(registry)
    }

    /// Register an external secret store implementation in this registry.
    pub fn register(&mut self, store: Arc<dyn ExternalSecretStore>) {
        let backend = store.backend();
        if backend.is_external() {
            self.stores.insert(backend, store);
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
    pub async fn backend_statuses(&self) -> Vec<ExternalBackendHealth> {
        let probes = SecretStorageBackend::ALL_EXTERNAL
            .into_iter()
            .map(|backend| async move {
                if let Some(store) = self.stores.get(&backend) {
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
            });
        futures::future::join_all(probes).await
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

        // Azure
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::AzureKeyVault,
                "https://prod-vault.vault.azure.net/secrets/pg-cred"
            )
            .is_ok()
        );
        assert!(
            validate_external_ref_syntax(
                SecretStorageBackend::AzureKeyVault,
                "https://evil.example.com/secrets/pg-cred"
            )
            .is_err()
        );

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

    #[tokio::test]
    async fn aws_secrets_manager_resolves_secret_with_sigv4_and_redacts_403() {
        let payload = serde_json::json!({ "SecretString": "pg-prod-token-val" }).to_string();
        let (endpoint, req_handle) = spawn_mock_http_server("200 OK", payload).await;

        let store = AwsSecretsManagerStore::new(AwsSecretsManagerConfig {
            region: "us-east-1".to_owned(),
            endpoint: Some(endpoint),
            access_key_id: Some("AKIAEXAMPLE123456789".to_owned()),
            secret_access_key: Some(Zeroizing::new("synthetic-aws-signing-key".to_owned())),
            session_token: None,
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
            session_token: None,
        })
        .expect("deny store");
        let err = deny_store
            .resolve_secret("prod/orders-db")
            .await
            .expect_err("must deny");
        assert!(matches!(err, KeyError::ExternalAccessDenied { .. }));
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

        let aws_status = statuses
            .iter()
            .find(|s| s.backend == SecretStorageBackend::AwsSecretsManager)
            .expect("aws status");
        let aws_msg = aws_status.message.as_deref().expect("aws hint");
        assert!(aws_msg.contains("UNBAK_AWS_SECRETS_REGION"));
        assert!(aws_msg.contains("UNBAK_AWS_SECRETS_ENABLED=true"));
        assert!(aws_msg.contains("AWS_REGION"));
        assert!(aws_msg.contains("AWS_ACCESS_KEY_ID"));
        assert!(aws_msg.contains("AWS_SECRET_ACCESS_KEY"));
        assert!(aws_msg.contains("AWS_SESSION_TOKEN"));
        assert!(!aws_msg.to_ascii_lowercase().contains("workload identity"));

        let vault_status = statuses
            .iter()
            .find(|s| s.backend == SecretStorageBackend::HashiCorpVault)
            .expect("vault status");
        let vault_msg = vault_status.message.as_deref().expect("vault hint");
        assert!(vault_msg.contains("UNBAK_VAULT_ADDR"));
        assert!(vault_msg.contains("UNBAK_VAULT_ENABLED=true"));
        assert!(vault_msg.contains("VAULT_ADDR"));
        assert!(vault_msg.contains("UNBAK_VAULT_TOKEN_FILE"));
        assert!(vault_msg.contains("UNBAK_VAULT_TOKEN"));
        assert!(vault_msg.contains("VAULT_TOKEN"));
        assert!(vault_msg.contains("UNBAK_VAULT_K8S_ROLE"));
    }

    #[test]
    fn vault_from_env_gates_ambient_vault_addr_behind_opt_in_and_names_activating_var() {
        let env_from = |pairs: &[(&str, &str)]| {
            let map: BTreeMap<String, String> = pairs
                .iter()
                .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
                .collect();
            move |name: &str| map.get(name).cloned()
        };

        // 1. Ambient VAULT_ADDR alone is ignored without UNBAK_VAULT_ENABLED=true.
        let ambient_only = HashiCorpVaultStore::from_env_with(env_from(&[(
            "VAULT_ADDR",
            "https://vault.example.com:8200",
        )]))
        .expect("ambient VAULT_ADDR alone must not error");
        assert!(ambient_only.is_none());

        // 2. UNBAK_VAULT_ENABLED=false with VAULT_ADDR is also ignored.
        let disabled = HashiCorpVaultStore::from_env_with(env_from(&[
            ("VAULT_ADDR", "https://vault.example.com:8200"),
            ("UNBAK_VAULT_ENABLED", "false"),
        ]))
        .expect("disabled UNBAK_VAULT_ENABLED must not error");
        assert!(disabled.is_none());

        // 3. Explicit UNBAK_VAULT_ADDR without auth fails closed naming UNBAK_VAULT_ADDR and all auth vars.
        let Err(err) = HashiCorpVaultStore::from_env_with(env_from(&[(
            "UNBAK_VAULT_ADDR",
            "https://vault.example.com:8200",
        )])) else {
            panic!("UNBAK_VAULT_ADDR without auth must fail");
        };
        match err {
            KeyError::ExternalBackendNotConfigured { backend, hint } => {
                assert_eq!(backend, "hashicorp_vault");
                assert!(hint.contains("UNBAK_VAULT_ADDR"));
                assert!(hint.contains("HashiCorp Vault"));
                assert!(hint.contains("UNBAK_VAULT_TOKEN_FILE"));
                assert!(hint.contains("UNBAK_VAULT_TOKEN"));
                assert!(hint.contains("VAULT_TOKEN"));
                assert!(hint.contains("UNBAK_VAULT_K8S_ROLE"));
            }
            other => panic!("unexpected error variant: {other:?}"),
        }

        // 4. UNBAK_VAULT_ENABLED=true (case-insensitive or "1") with VAULT_ADDR and no auth fails naming VAULT_ADDR.
        for enabled_val in ["true", "TRUE", "1"] {
            let Err(err) = HashiCorpVaultStore::from_env_with(env_from(&[
                ("UNBAK_VAULT_ENABLED", enabled_val),
                ("VAULT_ADDR", "https://vault.example.com:8200"),
            ])) else {
                panic!("enabled={enabled_val} with VAULT_ADDR and no auth must fail");
            };
            match err {
                KeyError::ExternalBackendNotConfigured { backend, hint } => {
                    assert_eq!(backend, "hashicorp_vault");
                    assert!(hint.contains("VAULT_ADDR"));
                    assert!(!hint.contains("UNBAK_VAULT_ADDR is set"));
                    assert!(hint.contains("HashiCorp Vault"));
                    assert!(hint.contains("UNBAK_VAULT_TOKEN_FILE"));
                    assert!(hint.contains("UNBAK_VAULT_TOKEN"));
                    assert!(hint.contains("VAULT_TOKEN"));
                    assert!(hint.contains("UNBAK_VAULT_K8S_ROLE"));
                }
                other => panic!("unexpected error variant for {enabled_val}: {other:?}"),
            }
        }

        // 5. Explicit UNBAK_VAULT_ADDR with auth succeeds.
        let explicit_ok = HashiCorpVaultStore::from_env_with(env_from(&[
            ("UNBAK_VAULT_ADDR", "https://vault.example.com:8200"),
            ("UNBAK_VAULT_TOKEN", "hvs.synthetic-token"),
        ]))
        .expect("explicit UNBAK_VAULT_ADDR with token must succeed");
        assert!(explicit_ok.is_some());

        // 6. UNBAK_VAULT_ENABLED=true + VAULT_ADDR + VAULT_TOKEN succeeds.
        let opted_in_ok = HashiCorpVaultStore::from_env_with(env_from(&[
            ("UNBAK_VAULT_ENABLED", "true"),
            ("VAULT_ADDR", "https://vault.example.com:8200"),
            ("VAULT_TOKEN", "hvs.synthetic-token"),
        ]))
        .expect("opted-in VAULT_ADDR with token must succeed");
        assert!(opted_in_ok.is_some());
    }

    async fn read_http_request(sock: &mut tokio::net::TcpStream) -> String {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let mut header_end = None;
        let mut content_len = 0_usize;
        loop {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if header_end.is_none()
                && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
            {
                let end = pos + 4;
                header_end = Some(end);
                let headers = String::from_utf8_lossy(&buf[..end]);
                for line in headers.lines() {
                    if let Some((k, v)) = line.split_once(':')
                        && k.eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse::<usize>().unwrap_or(0);
                    }
                }
            }
            if let Some(end) = header_end
                && buf.len() >= end + content_len
            {
                break;
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    async fn spawn_multi_mock_http_server<F>(handler: F) -> (String, tokio::task::JoinHandle<()>)
    where
        F: Fn(String) -> (&'static str, String, Option<Duration>) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let addr = listener.local_addr().expect("addr");
        let handler = Arc::new(handler);
        let handle = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let req = read_http_request(&mut sock).await;
                    let (status_line, body, delay) = handler(req);
                    if let Some(d) = delay {
                        tokio::time::sleep(d).await;
                    }
                    let resp = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn gcp_metadata_token_cache_coalesces_sequential_and_concurrent_requests() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let auth_calls = Arc::new(AtomicUsize::new(0));
        let secret_calls = Arc::new(AtomicUsize::new(0));
        let auth_calls_srv = Arc::clone(&auth_calls);
        let secret_calls_srv = Arc::clone(&secret_calls);
        let gcp_b64 = B64.encode(b"gcp-cached-secret");

        let (base_url, server_handle) = spawn_multi_mock_http_server(move |req| {
            if req.starts_with("GET /token ") {
                auth_calls_srv.fetch_add(1, Ordering::SeqCst);
                (
                    "200 OK",
                    serde_json::json!({
                        "access_token": "synthetic-gcp-tok-1",
                        "expires_in": 3600
                    })
                    .to_string(),
                    Some(Duration::from_millis(20)),
                )
            } else {
                secret_calls_srv.fetch_add(1, Ordering::SeqCst);
                if req.contains("authorization: Bearer synthetic-gcp-tok-1")
                    || req.contains("Authorization: Bearer synthetic-gcp-tok-1")
                {
                    (
                        "200 OK",
                        serde_json::json!({ "payload": { "data": gcp_b64 } }).to_string(),
                        None,
                    )
                } else {
                    (
                        "401 Unauthorized",
                        r#"{"error":"bad token"}"#.to_owned(),
                        None,
                    )
                }
            }
        })
        .await;

        let seq_store = GcpSecretManagerStore::new(GcpSecretManagerConfig {
            endpoint: base_url.clone(),
            token_file: None,
            access_token: None,
            metadata_token_url: Some(format!("{base_url}/token")),
        })
        .expect("gcp store");

        for _ in 0..4 {
            let val = seq_store
                .resolve_secret("projects/demo-proj/secrets/pg-cred")
                .await
                .expect("resolve gcp");
            assert_eq!(val.expose_secret(), b"gcp-cached-secret");
        }
        assert_eq!(auth_calls.load(Ordering::SeqCst), 1);
        assert_eq!(secret_calls.load(Ordering::SeqCst), 4);
        assert!(!format!("{seq_store:?}").contains("synthetic-gcp-tok-1"));

        // Concurrent burst on a fresh store must coalesce into 1 auth call.
        auth_calls.store(0, Ordering::SeqCst);
        secret_calls.store(0, Ordering::SeqCst);
        let conc_store = Arc::new(
            GcpSecretManagerStore::new(GcpSecretManagerConfig {
                endpoint: base_url.clone(),
                token_file: None,
                access_token: None,
                metadata_token_url: Some(format!("{base_url}/token")),
            })
            .expect("gcp store"),
        );
        let futs = (0..12).map(|_| {
            let s = Arc::clone(&conc_store);
            async move { s.resolve_secret("projects/demo-proj/secrets/pg-cred").await }
        });
        let results = futures::future::try_join_all(futs)
            .await
            .expect("concurrent gcp");
        assert_eq!(results.len(), 12);
        assert_eq!(auth_calls.load(Ordering::SeqCst), 1);
        assert_eq!(secret_calls.load(Ordering::SeqCst), 12);
        server_handle.abort();
    }

    #[tokio::test]
    async fn azure_imds_token_cache_parses_string_expires_in_and_coalesces_requests() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let auth_calls = Arc::new(AtomicUsize::new(0));
        let secret_calls = Arc::new(AtomicUsize::new(0));
        let auth_calls_srv = Arc::clone(&auth_calls);
        let secret_calls_srv = Arc::clone(&secret_calls);

        let (base_url, server_handle) = spawn_multi_mock_http_server(move |req| {
            if req.starts_with("GET /imds ") {
                auth_calls_srv.fetch_add(1, Ordering::SeqCst);
                (
                    "200 OK",
                    serde_json::json!({
                        "access_token": "synthetic-az-tok-1",
                        "expires_in": "3599"
                    })
                    .to_string(),
                    Some(Duration::from_millis(20)),
                )
            } else {
                secret_calls_srv.fetch_add(1, Ordering::SeqCst);
                if req.contains("authorization: Bearer synthetic-az-tok-1")
                    || req.contains("Authorization: Bearer synthetic-az-tok-1")
                {
                    (
                        "200 OK",
                        serde_json::json!({ "value": "azure-cached-secret" }).to_string(),
                        None,
                    )
                } else {
                    (
                        "401 Unauthorized",
                        r#"{"error":"bad token"}"#.to_owned(),
                        None,
                    )
                }
            }
        })
        .await;

        let seq_store = AzureKeyVaultStore::new(AzureKeyVaultConfig {
            default_vault_url: None,
            endpoint_override: Some(base_url.clone()),
            token_file: None,
            access_token: None,
            imds_token_url: Some(format!("{base_url}/imds")),
        })
        .expect("azure store");

        for _ in 0..4 {
            let val = seq_store
                .resolve_secret("https://prod-vault.vault.azure.net/secrets/pg-cred")
                .await
                .expect("resolve azure");
            assert_eq!(val.expose_secret(), b"azure-cached-secret");
        }
        assert_eq!(auth_calls.load(Ordering::SeqCst), 1);
        assert_eq!(secret_calls.load(Ordering::SeqCst), 4);

        auth_calls.store(0, Ordering::SeqCst);
        secret_calls.store(0, Ordering::SeqCst);
        let conc_store = Arc::new(
            AzureKeyVaultStore::new(AzureKeyVaultConfig {
                default_vault_url: None,
                endpoint_override: Some(base_url.clone()),
                token_file: None,
                access_token: None,
                imds_token_url: Some(format!("{base_url}/imds")),
            })
            .expect("azure store"),
        );
        let futs = (0..12).map(|_| {
            let s = Arc::clone(&conc_store);
            async move {
                s.resolve_secret("https://prod-vault.vault.azure.net/secrets/pg-cred")
                    .await
            }
        });
        let results = futures::future::try_join_all(futs)
            .await
            .expect("concurrent azure");
        assert_eq!(results.len(), 12);
        assert_eq!(auth_calls.load(Ordering::SeqCst), 1);
        assert_eq!(secret_calls.load(Ordering::SeqCst), 12);
        server_handle.abort();
    }

    #[tokio::test]
    async fn vault_kubernetes_auth_caches_client_token_across_bursts() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let jwt_path =
            std::env::temp_dir().join(format!("unbak-vault-k8s-jwt-{}.txt", std::process::id()));
        std::fs::write(&jwt_path, "synthetic-k8s-jwt-token\n").expect("write jwt");

        let login_calls = Arc::new(AtomicUsize::new(0));
        let secret_calls = Arc::new(AtomicUsize::new(0));
        let login_calls_srv = Arc::clone(&login_calls);
        let secret_calls_srv = Arc::clone(&secret_calls);

        let (base_url, server_handle) = spawn_multi_mock_http_server(move |req| {
            if req.starts_with("POST /v1/auth/kubernetes/login ") {
                login_calls_srv.fetch_add(1, Ordering::SeqCst);
                (
                    "200 OK",
                    serde_json::json!({
                        "auth": {
                            "client_token": "hvs.synthetic-k8s-tok",
                            "lease_duration": 3600
                        }
                    })
                    .to_string(),
                    Some(Duration::from_millis(20)),
                )
            } else {
                secret_calls_srv.fetch_add(1, Ordering::SeqCst);
                if req.contains("x-vault-token: hvs.synthetic-k8s-tok")
                    || req.contains("X-Vault-Token: hvs.synthetic-k8s-tok")
                {
                    (
                        "200 OK",
                        serde_json::json!({
                            "data": { "data": { "cred": "vault-cached-val" } }
                        })
                        .to_string(),
                        None,
                    )
                } else {
                    (
                        "403 Forbidden",
                        r#"{"errors":["permission denied"]}"#.to_owned(),
                        None,
                    )
                }
            }
        })
        .await;

        let make_store = || {
            HashiCorpVaultStore::new(HashiCorpVaultConfig {
                address: base_url.clone(),
                namespace: None,
                kv_version: 2,
                auth: HashiCorpVaultAuth::Kubernetes {
                    mount: "kubernetes".to_owned(),
                    role: "unbak-reader".to_owned(),
                    jwt_path: jwt_path.clone(),
                },
            })
            .expect("vault store")
        };

        let seq_store = make_store();
        for _ in 0..4 {
            let val = seq_store
                .resolve_secret("secret/prod/pg#cred")
                .await
                .expect("resolve vault");
            assert_eq!(val.expose_secret(), b"vault-cached-val");
        }
        assert_eq!(login_calls.load(Ordering::SeqCst), 1);
        assert_eq!(secret_calls.load(Ordering::SeqCst), 4);

        login_calls.store(0, Ordering::SeqCst);
        secret_calls.store(0, Ordering::SeqCst);
        let conc_store = Arc::new(make_store());
        let futs = (0..12).map(|_| {
            let s = Arc::clone(&conc_store);
            async move { s.resolve_secret("secret/prod/pg#cred").await }
        });
        let results = futures::future::try_join_all(futs)
            .await
            .expect("concurrent vault");
        assert_eq!(results.len(), 12);
        assert_eq!(login_calls.load(Ordering::SeqCst), 1);
        assert_eq!(secret_calls.load(Ordering::SeqCst), 12);

        server_handle.abort();
        let _ = std::fs::remove_file(&jwt_path);
    }

    #[tokio::test]
    async fn token_cache_refreshes_after_expiry_and_respects_generation_invalidation() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        // Verify TTL margin calculations (60s margin for long leases, half TTL for short leases,
        // conservative 30s effective fallback when omitted, 0s for zero TTL).
        assert_eq!(
            compute_cache_ttl(Some(Duration::from_hours(1))),
            Duration::from_mins(59)
        );
        assert_eq!(
            compute_cache_ttl(Some(Duration::from_mins(2))),
            Duration::from_mins(1)
        );
        assert_eq!(
            compute_cache_ttl(Some(Duration::from_secs(10))),
            Duration::from_secs(5)
        );
        assert_eq!(compute_cache_ttl(None), Duration::from_secs(30));
        assert_eq!(compute_cache_ttl(Some(Duration::ZERO)), Duration::ZERO);

        let cache = AsyncTokenCache::new();
        let calls = Arc::new(AtomicUsize::new(0));

        // 80ms raw TTL => 40ms effective cache TTL after half-TTL margin.
        let lease1 = cache
            .get_or_refresh(|| {
                let c = Arc::clone(&calls);
                async move {
                    let n = c.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok((
                        Zeroizing::new(format!("tok-{n}")),
                        Some(Duration::from_millis(80)),
                    ))
                }
            })
            .await
            .expect("first fetch");
        assert_eq!(lease1.token.as_str(), "tok-1");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Immediate follow-up hits cache.
        let lease1_hit = cache
            .get_or_refresh(|| async {
                Ok((
                    Zeroizing::new("unexpected".to_owned()),
                    Some(Duration::from_millis(80)),
                ))
            })
            .await
            .expect("cache hit");
        assert_eq!(lease1_hit.token.as_str(), "tok-1");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Wait past the 40ms effective TTL: refreshes cleanly.
        tokio::time::sleep(Duration::from_millis(55)).await;
        let lease2 = cache
            .get_or_refresh(|| {
                let c = Arc::clone(&calls);
                async move {
                    let n = c.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok((
                        Zeroizing::new(format!("tok-{n}")),
                        Some(Duration::from_secs(120)),
                    ))
                }
            })
            .await
            .expect("second fetch");
        assert_eq!(lease2.token.as_str(), "tok-2");
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Invalidating stale generation 1 must NOT evict generation 2.
        if let TokenSource::HttpCache(gen1) = lease1.source {
            cache.invalidate(gen1);
        }
        let lease2_still_cached = cache
            .get_or_refresh(|| async { Ok((Zeroizing::new("unexpected".to_owned()), None)) })
            .await
            .expect("gen2 still cached");
        assert_eq!(lease2_still_cached.token.as_str(), "tok-2");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn gcp_401_invalidates_cache_and_retries_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let gcp_auth = Arc::new(AtomicUsize::new(0));
        let gcp_sec = Arc::new(AtomicUsize::new(0));
        let gcp_auth_srv = Arc::clone(&gcp_auth);
        let gcp_sec_srv = Arc::clone(&gcp_sec);
        let gcp_b64 = B64.encode(b"gcp-after-retry");

        let (gcp_url, gcp_srv) = spawn_multi_mock_http_server(move |req| {
            if req.starts_with("GET /token ") {
                let n = gcp_auth_srv.fetch_add(1, Ordering::SeqCst) + 1;
                (
                    "200 OK",
                    serde_json::json!({ "access_token": format!("gcp-tok-{n}"), "expires_in": 3600 })
                        .to_string(),
                    None,
                )
            } else {
                gcp_sec_srv.fetch_add(1, Ordering::SeqCst);
                if req.contains("Bearer gcp-tok-2") {
                    (
                        "200 OK",
                        serde_json::json!({ "payload": { "data": gcp_b64 } }).to_string(),
                        None,
                    )
                } else {
                    ("401 Unauthorized", r#"{"error":"revoked"}"#.to_owned(), None)
                }
            }
        })
        .await;

        let gcp = GcpSecretManagerStore::new(GcpSecretManagerConfig {
            endpoint: gcp_url.clone(),
            token_file: None,
            access_token: None,
            metadata_token_url: Some(format!("{gcp_url}/token")),
        })
        .expect("gcp store");
        let val = gcp
            .resolve_secret("projects/demo-proj/secrets/pg-cred")
            .await
            .expect("gcp retry succeeds");
        assert_eq!(val.expose_secret(), b"gcp-after-retry");
        assert_eq!(gcp_auth.load(Ordering::SeqCst), 2);
        assert_eq!(gcp_sec.load(Ordering::SeqCst), 2);
        gcp_srv.abort();
    }

    #[tokio::test]
    async fn azure_401_invalidates_cache_and_retries_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let az_auth = Arc::new(AtomicUsize::new(0));
        let az_sec = Arc::new(AtomicUsize::new(0));
        let az_auth_srv = Arc::clone(&az_auth);
        let az_sec_srv = Arc::clone(&az_sec);

        let (az_url, az_srv) = spawn_multi_mock_http_server(move |req| {
            if req.starts_with("GET /imds ") {
                let n = az_auth_srv.fetch_add(1, Ordering::SeqCst) + 1;
                (
                    "200 OK",
                    serde_json::json!({ "access_token": format!("az-tok-{n}"), "expires_in": "3600" })
                        .to_string(),
                    None,
                )
            } else {
                az_sec_srv.fetch_add(1, Ordering::SeqCst);
                if req.contains("Bearer az-tok-2") {
                    ("200 OK", serde_json::json!({ "value": "az-after-retry" }).to_string(), None)
                } else {
                    ("401 Unauthorized", r#"{"error":"revoked"}"#.to_owned(), None)
                }
            }
        })
        .await;

        let az = AzureKeyVaultStore::new(AzureKeyVaultConfig {
            default_vault_url: None,
            endpoint_override: Some(az_url.clone()),
            token_file: None,
            access_token: None,
            imds_token_url: Some(format!("{az_url}/imds")),
        })
        .expect("azure store");
        let val = az
            .resolve_secret("https://prod-vault.vault.azure.net/secrets/pg-cred")
            .await
            .expect("azure retry succeeds");
        assert_eq!(val.expose_secret(), b"az-after-retry");
        assert_eq!(az_auth.load(Ordering::SeqCst), 2);
        assert_eq!(az_sec.load(Ordering::SeqCst), 2);
        az_srv.abort();
    }

    #[tokio::test]
    async fn vault_403_invalidates_cache_and_retries_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let jwt_path =
            std::env::temp_dir().join(format!("unbak-vault-403-jwt-{}.txt", std::process::id()));
        std::fs::write(&jwt_path, "synthetic-jwt\n").expect("write jwt");
        let v_login = Arc::new(AtomicUsize::new(0));
        let v_sec = Arc::new(AtomicUsize::new(0));
        let v_login_srv = Arc::clone(&v_login);
        let v_sec_srv = Arc::clone(&v_sec);

        let (v_url, v_srv) = spawn_multi_mock_http_server(move |req| {
            if req.starts_with("POST /v1/auth/kubernetes/login ") {
                let n = v_login_srv.fetch_add(1, Ordering::SeqCst) + 1;
                (
                    "200 OK",
                    serde_json::json!({
                        "auth": { "client_token": format!("hvs.tok-{n}"), "lease_duration": 3600 }
                    })
                    .to_string(),
                    None,
                )
            } else {
                v_sec_srv.fetch_add(1, Ordering::SeqCst);
                if req.contains("hvs.tok-2") {
                    (
                        "200 OK",
                        serde_json::json!({ "data": { "data": { "cred": "vault-after-retry" } } })
                            .to_string(),
                        None,
                    )
                } else {
                    (
                        "403 Forbidden",
                        r#"{"errors":["revoked"]}"#.to_owned(),
                        None,
                    )
                }
            }
        })
        .await;

        let vault = HashiCorpVaultStore::new(HashiCorpVaultConfig {
            address: v_url,
            namespace: None,
            kv_version: 2,
            auth: HashiCorpVaultAuth::Kubernetes {
                mount: "kubernetes".to_owned(),
                role: "unbak-reader".to_owned(),
                jwt_path: jwt_path.clone(),
            },
        })
        .expect("vault store");
        let val = vault
            .resolve_secret("secret/prod/pg#cred")
            .await
            .expect("vault retry succeeds");
        assert_eq!(val.expose_secret(), b"vault-after-retry");
        assert_eq!(v_login.load(Ordering::SeqCst), 2);
        assert_eq!(v_sec.load(Ordering::SeqCst), 2);
        v_srv.abort();
        let _ = std::fs::remove_file(&jwt_path);
    }

    #[tokio::test]
    async fn failed_auth_refresh_does_not_cache_errors_or_wedge_callers() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let auth_calls = Arc::new(AtomicUsize::new(0));
        let auth_calls_srv = Arc::clone(&auth_calls);
        let gcp_b64 = B64.encode(b"gcp-recovered");

        let (base_url, server_handle) = spawn_multi_mock_http_server(move |req| {
            if req.starts_with("GET /token ") {
                let n = auth_calls_srv.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    (
                        "500 Internal Server Error",
                        r#"{"error":"transient"}"#.to_owned(),
                        None,
                    )
                } else {
                    (
                        "200 OK",
                        serde_json::json!({ "access_token": "gcp-tok-ok", "expires_in": 3600 })
                            .to_string(),
                        None,
                    )
                }
            } else {
                (
                    "200 OK",
                    serde_json::json!({ "payload": { "data": gcp_b64 } }).to_string(),
                    None,
                )
            }
        })
        .await;

        let store = GcpSecretManagerStore::new(GcpSecretManagerConfig {
            endpoint: base_url.clone(),
            token_file: None,
            access_token: None,
            metadata_token_url: Some(format!("{base_url}/token")),
        })
        .expect("gcp store");

        let err = store
            .resolve_secret("projects/demo-proj/secrets/pg-cred")
            .await
            .expect_err("first call must fail");
        assert!(matches!(err, KeyError::ExternalAccessDenied { .. }));

        let val = store
            .resolve_secret("projects/demo-proj/secrets/pg-cred")
            .await
            .expect("second call must recover immediately");
        assert_eq!(val.expose_secret(), b"gcp-recovered");
        assert_eq!(auth_calls.load(Ordering::SeqCst), 2);
        server_handle.abort();
    }

    #[tokio::test]
    async fn token_file_rotation_reloads_on_disk_update_without_blocking() {
        let token_path =
            std::env::temp_dir().join(format!("unbak-gcp-token-rotate-{}.txt", std::process::id()));
        std::fs::write(&token_path, "file-tok-v1\n").expect("write initial token");

        let (base_url, server_handle) = spawn_multi_mock_http_server(move |req| {
            let payload_val = if req.contains("Bearer file-tok-v2-rotated") {
                "secret-v2"
            } else if req.contains("Bearer file-tok-v1") {
                "secret-v1"
            } else {
                return (
                    "401 Unauthorized",
                    r#"{"error":"unknown"}"#.to_owned(),
                    None,
                );
            };
            let b64 = B64.encode(payload_val.as_bytes());
            (
                "200 OK",
                serde_json::json!({ "payload": { "data": b64 } }).to_string(),
                None,
            )
        })
        .await;

        let store = GcpSecretManagerStore::new(GcpSecretManagerConfig {
            endpoint: base_url,
            token_file: Some(token_path.clone()),
            access_token: None,
            metadata_token_url: None,
        })
        .expect("gcp store");

        let v1 = store
            .resolve_secret("projects/demo-proj/secrets/pg-cred")
            .await
            .expect("initial file token");
        assert_eq!(v1.expose_secret(), b"secret-v1");

        // Second call hits file cache.
        let v1_cached = store
            .resolve_secret("projects/demo-proj/secrets/pg-cred")
            .await
            .expect("cached file token");
        assert_eq!(v1_cached.expose_secret(), b"secret-v1");

        // Rotate token file on disk with different length and updated mtime.
        std::fs::write(&token_path, "file-tok-v2-rotated\n").expect("write rotated token");
        let v2 = store
            .resolve_secret("projects/demo-proj/secrets/pg-cred")
            .await
            .expect("rotated file token");
        assert_eq!(v2.expose_secret(), b"secret-v2");

        server_handle.abort();
        let _ = std::fs::remove_file(&token_path);
    }

    struct StubHealthStore {
        backend: SecretStorageBackend,
        delay: Duration,
        healthy: bool,
        message: Option<String>,
        barrier: Option<Arc<tokio::sync::Barrier>>,
        in_flight: Option<Arc<std::sync::atomic::AtomicUsize>>,
        max_in_flight: Option<Arc<std::sync::atomic::AtomicUsize>>,
    }

    #[async_trait]
    impl ExternalSecretStore for StubHealthStore {
        fn backend(&self) -> SecretStorageBackend {
            self.backend
        }

        async fn resolve_secret(&self, _external_ref: &str) -> Result<SecretBytes> {
            Err(KeyError::ExternalStoreError {
                backend: self.backend.as_str(),
                reason: "stub store does not resolve secrets".to_owned(),
            })
        }

        async fn health_check(&self) -> ExternalBackendHealth {
            use std::sync::atomic::Ordering;

            if let (Some(in_flight), Some(max_in_flight)) = (&self.in_flight, &self.max_in_flight) {
                let current = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                max_in_flight.fetch_max(current, Ordering::SeqCst);
            }
            if let Some(barrier) = &self.barrier {
                barrier.wait().await;
            }
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            if let Some(in_flight) = &self.in_flight {
                in_flight.fetch_sub(1, Ordering::SeqCst);
            }
            ExternalBackendHealth {
                backend: self.backend,
                label: self.backend.label().to_owned(),
                configured: true,
                healthy: self.healthy,
                message: self.message.clone(),
            }
        }
    }

    #[tokio::test]
    async fn backend_statuses_runs_health_checks_concurrently_and_preserves_canonical_order() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let barrier = Arc::new(tokio::sync::Barrier::new(
            SecretStorageBackend::ALL_EXTERNAL.len(),
        ));
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_in_flight = Arc::new(AtomicUsize::new(0));
        let delays = [
            (
                SecretStorageBackend::AwsSecretsManager,
                Duration::from_millis(80),
            ),
            (
                SecretStorageBackend::GcpSecretManager,
                Duration::from_millis(60),
            ),
            (
                SecretStorageBackend::AzureKeyVault,
                Duration::from_millis(30),
            ),
            (
                SecretStorageBackend::HashiCorpVault,
                Duration::from_millis(10),
            ),
        ];

        let mut registry = ExternalSecretStoreRegistry::new();
        for (backend, delay) in delays {
            registry.register(Arc::new(StubHealthStore {
                backend,
                delay,
                healthy: true,
                message: Some(format!("{} ok", backend.as_str())),
                barrier: Some(Arc::clone(&barrier)),
                in_flight: Some(Arc::clone(&in_flight)),
                max_in_flight: Some(Arc::clone(&max_in_flight)),
            }));
        }

        let statuses = tokio::time::timeout(Duration::from_secs(2), registry.backend_statuses())
            .await
            .expect("all external health checks must execute concurrently");

        assert_eq!(max_in_flight.load(Ordering::SeqCst), 4);
        assert_eq!(in_flight.load(Ordering::SeqCst), 0);

        let returned_backends: Vec<SecretStorageBackend> =
            statuses.iter().map(|status| status.backend).collect();
        assert_eq!(returned_backends, SecretStorageBackend::ALL_EXTERNAL);
        assert!(
            statuses
                .iter()
                .all(|status| status.configured && status.healthy)
        );
    }

    #[tokio::test]
    async fn backend_statuses_reports_mixed_configured_unhealthy_and_unconfigured_in_order() {
        let mut registry = ExternalSecretStoreRegistry::new();
        registry.register(Arc::new(StubHealthStore {
            backend: SecretStorageBackend::AwsSecretsManager,
            delay: Duration::from_millis(40),
            healthy: false,
            message: Some("probe timed out".to_owned()),
            barrier: None,
            in_flight: None,
            max_in_flight: None,
        }));
        registry.register(Arc::new(StubHealthStore {
            backend: SecretStorageBackend::AzureKeyVault,
            delay: Duration::from_millis(10),
            healthy: true,
            message: Some("reachable".to_owned()),
            barrier: None,
            in_flight: None,
            max_in_flight: None,
        }));

        let statuses = registry.backend_statuses().await;
        let returned_backends: Vec<SecretStorageBackend> =
            statuses.iter().map(|status| status.backend).collect();
        assert_eq!(returned_backends, SecretStorageBackend::ALL_EXTERNAL);

        assert!(statuses[0].configured);
        assert!(!statuses[0].healthy);
        assert_eq!(statuses[0].message.as_deref(), Some("probe timed out"));

        assert!(!statuses[1].configured);
        assert!(!statuses[1].healthy);
        assert_eq!(
            statuses[1].message.as_deref(),
            Some(SecretStorageBackend::GcpSecretManager.configuration_hint())
        );

        assert!(statuses[2].configured);
        assert!(statuses[2].healthy);
        assert_eq!(statuses[2].message.as_deref(), Some("reachable"));

        assert!(!statuses[3].configured);
        assert!(!statuses[3].healthy);
        assert_eq!(
            statuses[3].message.as_deref(),
            Some(SecretStorageBackend::HashiCorpVault.configuration_hint())
        );
    }
}
