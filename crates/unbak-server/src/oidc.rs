//! Environment-driven OpenID Connect (OIDC) SSO authentication with PKCE (`S256`),
//! `state`/`nonce`/cookie CSRF verification, JWKS-backed ID token signature validation,
//! and automatic IdP group-to-RBAC role synchronization.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::error::Error as StdError;
use std::ffi::OsString;
use std::fmt;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aws_lc_rs::rsa::PublicKeyComponents;
use aws_lc_rs::signature::{
    ECDSA_P256_SHA256_FIXED, ECDSA_P384_SHA384_FIXED, ED25519, RSA_PKCS1_2048_8192_SHA256,
    RSA_PKCS1_2048_8192_SHA384, RSA_PKCS1_2048_8192_SHA512, RSA_PSS_2048_8192_SHA256,
    RSA_PSS_2048_8192_SHA384, RSA_PSS_2048_8192_SHA512, UnparsedPublicKey,
};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::Timestamp;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq as _;
use tokio::net::lookup_host;
use tokio::sync::RwLock;
use tokio::time::timeout;
use unbak_core::Zeroizing;

use crate::auth::{ZeroizingSecret, secret_string};
use crate::error::{Result, ServerError};
use crate::models::{
    LoginResponse, OidcAdminConfigResponse, OidcStatusResponse, OidcUserUpsert, Role,
};
use crate::probes::{ProbePolicy, validate_probe_hostname, validate_probe_ip};

/// Cookie name used to bind an OIDC authorization transaction to the initiating browser.
pub const OIDC_TX_COOKIE_NAME: &str = "unbak_oidc_tx";

/// Default space-separated OIDC scopes requested when `UNBAK_OIDC_SCOPES` is unset.
const DEFAULT_OIDC_SCOPES: &str = "openid profile email groups";

/// Default ID token claim holding group memberships when `UNBAK_OIDC_GROUPS_CLAIM` is unset.
const DEFAULT_OIDC_GROUPS_CLAIM: &str = "groups";

/// Default OIDC session TTL in hours when `UNBAK_OIDC_SESSION_TTL_HOURS` is unset.
const DEFAULT_OIDC_SESSION_TTL_HOURS: u64 = 8;

/// Maximum allowed OIDC session TTL in hours (7 days).
const MAX_OIDC_SESSION_TTL_HOURS: u64 = 168;

/// Maximum pending OIDC authorization transactions held in memory.
const MAX_PENDING_TRANSACTIONS: usize = 1024;

/// Maximum pending single-use callback exchange codes held in memory.
const MAX_PENDING_EXCHANGES: usize = 1024;

/// Lifetime of an in-flight OIDC authorization transaction (`state` + `nonce` + PKCE verifier).
const TRANSACTION_TTL: Duration = Duration::from_secs(600);

/// Lifetime of a single-use callback exchange code (`POST /api/auth/oidc/exchange`).
const EXCHANGE_CODE_TTL: Duration = Duration::from_secs(60);

/// Cache TTL for OIDC discovery metadata and JWKS keys.
const METADATA_CACHE_TTL: Duration = Duration::from_secs(300);

/// Minimum cooldown between forced JWKS refreshes triggered by unknown/failed signatures.
const JWKS_FORCE_REFRESH_COOLDOWN: Duration = Duration::from_secs(30);

/// Maximum response body size accepted from `/.well-known/openid-configuration`.
const MAX_DISCOVERY_BODY_BYTES: usize = 64 * 1024;

/// Maximum response body size accepted from the OIDC token endpoint.
const MAX_TOKEN_BODY_BYTES: usize = 64 * 1024;

/// Maximum response body size accepted from the OIDC JWKS endpoint.
const MAX_JWKS_BODY_BYTES: usize = 256 * 1024;

/// Maximum file size accepted for `UNBAK_OIDC_CLIENT_SECRET_FILE`.
const MAX_CLIENT_SECRET_FILE_BYTES: u64 = 16 * 1024;

/// Timeout for outbound DNS resolution when contacting OIDC endpoints.
const OIDC_DNS_TIMEOUT: Duration = Duration::from_secs(5);

/// Clock skew leeway applied when checking JWT `exp` and `nbf` claims.
const JWT_CLOCK_SKEW_SECS: i64 = 60;

/// Maximum allowed length for a `return_to` relative console path.
const MAX_RETURN_TO_LEN: usize = 512;

/// Raw environment variables collected at binary startup for OIDC configuration.
///
/// Kept as a plain data struct so library code never calls `std::env::var` directly
/// (enforced by `clippy.toml`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OidcEnvInput {
    /// `UNBAK_OIDC_ENABLED`
    pub enabled: Option<OsString>,
    /// `UNBAK_OIDC_ISSUER_URL`
    pub issuer_url: Option<OsString>,
    /// `UNBAK_OIDC_CLIENT_ID`
    pub client_id: Option<OsString>,
    /// `UNBAK_OIDC_CLIENT_SECRET`
    pub client_secret: Option<OsString>,
    /// `UNBAK_OIDC_CLIENT_SECRET_FILE` (file-backed alternative to `UNBAK_OIDC_CLIENT_SECRET`)
    pub client_secret_file: Option<OsString>,
    /// `UNBAK_OIDC_REDIRECT_URL`
    pub redirect_url: Option<OsString>,
    /// `UNBAK_OIDC_SCOPES`
    pub scopes: Option<OsString>,
    /// `UNBAK_OIDC_GROUPS_CLAIM`
    pub groups_claim: Option<OsString>,
    /// `UNBAK_OIDC_ROLE_MAPPING_JSON`
    pub role_mapping_json: Option<OsString>,
    /// `UNBAK_OIDC_COOKIE_SECURE` (preferred)
    pub cookie_secure: Option<OsString>,
    /// `UNBAK_COOKIE_SECURE` (Helm template compatibility fallback)
    pub legacy_cookie_secure: Option<OsString>,
    /// `UNBAK_OIDC_SESSION_TTL_HOURS` (preferred)
    pub session_ttl_hours: Option<OsString>,
    /// `UNBAK_SESSION_TTL_HOURS` (Helm template compatibility fallback)
    pub legacy_session_ttl_hours: Option<OsString>,
    /// `UNBAK_OIDC_REQUIRE_SSO_AUTH`
    pub require_sso_auth: Option<OsString>,
}

/// Validated, fail-closed OIDC configuration loaded from `UNBAK_OIDC_*` environment variables.
///
/// Custom [`fmt::Debug`] redacts `client_secret`.
pub struct OidcConfig {
    /// Normalized OpenID Connect discovery issuer URL (without trailing slash).
    pub issuer_url: String,
    /// Human-readable identity provider label derived from `issuer_url` (e.g. `"Okta"`).
    pub provider_label: String,
    /// OAuth 2.0 / OIDC client identifier.
    pub client_id: String,
    /// OAuth 2.0 / OIDC client secret held in a redacted zeroizing buffer.
    client_secret: ZeroizingSecret,
    /// Registered OIDC redirect URI (`https://.../api/auth/oidc/callback`).
    pub redirect_url: String,
    /// Requested OIDC scopes (always includes `"openid"`).
    pub scopes: Vec<String>,
    /// ID token claim name containing the user's IdP groups.
    pub groups_claim: String,
    /// Canonical Unbak RBAC role slug -> sorted list of IdP group names.
    pub role_mapping: BTreeMap<String, Vec<String>>,
    /// Whether the OIDC transaction cookie sets the `Secure` attribute.
    pub cookie_secure: bool,
    /// Session lifetime in hours for minted `ML-DSA-65` bearer tokens.
    pub session_ttl_hours: u64,
    /// When `true`, local password console sign-in is disabled (worker service accounts remain permitted).
    pub require_sso_auth: bool,
}

impl fmt::Debug for OidcConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OidcConfig")
            .field("issuer_url", &self.issuer_url)
            .field("provider_label", &self.provider_label)
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field("redirect_url", &self.redirect_url)
            .field("scopes", &self.scopes)
            .field("groups_claim", &self.groups_claim)
            .field("role_mapping", &self.role_mapping)
            .field("cookie_secure", &self.cookie_secure)
            .field("session_ttl_hours", &self.session_ttl_hours)
            .field("require_sso_auth", &self.require_sso_auth)
            .finish()
    }
}

impl OidcConfig {
    /// Parse and validate `UNBAK_OIDC_*` environment inputs.
    ///
    /// Returns `Ok(None)` when `UNBAK_OIDC_ENABLED` is unset or `false`.
    /// Fails closed with a descriptive error if `UNBAK_OIDC_ENABLED=true` and any required
    /// parameter or `UNBAK_OIDC_ROLE_MAPPING_JSON` is missing or malformed.
    ///
    /// # Errors
    /// Returns an error string describing the invalid or missing configuration variable.
    pub fn from_env_input(input: &OidcEnvInput) -> std::result::Result<Option<Self>, String> {
        let enabled = parse_optional_bool("UNBAK_OIDC_ENABLED", input.enabled.as_deref(), false)?;
        if !enabled {
            return Ok(None);
        }

        let raw_issuer =
            require_non_empty_utf8("UNBAK_OIDC_ISSUER_URL", input.issuer_url.as_deref())?;
        let issuer_url = validate_oidc_url("UNBAK_OIDC_ISSUER_URL", &raw_issuer, true, true)?;
        let provider_label = derive_provider_label(&issuer_url);

        let client_id = require_non_empty_utf8("UNBAK_OIDC_CLIENT_ID", input.client_id.as_deref())?;
        let client_secret = load_oidc_client_secret(
            input.client_secret.as_deref(),
            input.client_secret_file.as_deref(),
        )?;

        let raw_redirect =
            require_non_empty_utf8("UNBAK_OIDC_REDIRECT_URL", input.redirect_url.as_deref())?;
        let redirect_url =
            validate_oidc_url("UNBAK_OIDC_REDIRECT_URL", &raw_redirect, false, true)?;

        let scopes_raw = optional_non_empty_utf8("UNBAK_OIDC_SCOPES", input.scopes.as_deref())?
            .unwrap_or_else(|| DEFAULT_OIDC_SCOPES.to_owned());
        let scopes: Vec<String> = scopes_raw
            .split_whitespace()
            .map(ToOwned::to_owned)
            .collect();
        if scopes.is_empty() || !scopes.iter().any(|s| s == "openid") {
            return Err("UNBAK_OIDC_SCOPES must be non-empty and include `openid`".to_owned());
        }

        let groups_claim =
            optional_non_empty_utf8("UNBAK_OIDC_GROUPS_CLAIM", input.groups_claim.as_deref())?
                .unwrap_or_else(|| DEFAULT_OIDC_GROUPS_CLAIM.to_owned());
        if groups_claim.contains(char::is_whitespace) {
            return Err("UNBAK_OIDC_GROUPS_CLAIM must not contain whitespace".to_owned());
        }

        let role_mapping_raw = require_non_empty_utf8(
            "UNBAK_OIDC_ROLE_MAPPING_JSON",
            input.role_mapping_json.as_deref(),
        )?;
        let role_mapping = parse_role_mapping_json(&role_mapping_raw)?;

        let cookie_secure = if input.cookie_secure.is_some() {
            parse_optional_bool(
                "UNBAK_OIDC_COOKIE_SECURE",
                input.cookie_secure.as_deref(),
                true,
            )?
        } else {
            parse_optional_bool(
                "UNBAK_COOKIE_SECURE",
                input.legacy_cookie_secure.as_deref(),
                true,
            )?
        };

        let session_ttl_hours = if input.session_ttl_hours.is_some() {
            parse_session_ttl_hours(
                "UNBAK_OIDC_SESSION_TTL_HOURS",
                input.session_ttl_hours.as_deref(),
            )?
        } else {
            parse_session_ttl_hours(
                "UNBAK_SESSION_TTL_HOURS",
                input.legacy_session_ttl_hours.as_deref(),
            )?
        };

        let require_sso_auth = parse_optional_bool(
            "UNBAK_OIDC_REQUIRE_SSO_AUTH",
            input.require_sso_auth.as_deref(),
            false,
        )?;

        Ok(Some(Self {
            issuer_url,
            provider_label,
            client_id,
            client_secret,
            redirect_url,
            scopes,
            groups_claim,
            role_mapping,
            cookie_secure,
            session_ttl_hours,
            require_sso_auth,
        }))
    }

    /// Build the public capability summary returned by `GET /api/auth/oidc/status`.
    #[must_use]
    pub fn status_response(&self) -> OidcStatusResponse {
        OidcStatusResponse {
            enabled: true,
            provider_label: Some(self.provider_label.clone()),
            require_sso_auth: self.require_sso_auth,
        }
    }

    /// Build the read-only administrator summary returned by `GET /api/auth/oidc/config`.
    ///
    /// Never includes `client_secret`.
    #[must_use]
    pub fn admin_config_response(&self) -> OidcAdminConfigResponse {
        OidcAdminConfigResponse {
            enabled: true,
            provider_label: Some(self.provider_label.clone()),
            issuer_url: Some(self.issuer_url.clone()),
            client_id: Some(self.client_id.clone()),
            redirect_url: Some(self.redirect_url.clone()),
            scopes: self.scopes.clone(),
            groups_claim: Some(self.groups_claim.clone()),
            role_mapping: self.role_mapping.clone(),
            require_sso_auth: self.require_sso_auth,
            cookie_secure: self.cookie_secure,
            session_ttl_hours: self.session_ttl_hours,
        }
    }

    /// Map a list of IdP group names to canonical Unbak RBAC role slugs.
    #[must_use]
    pub fn resolve_roles_for_groups(&self, groups: &[String]) -> Vec<String> {
        let group_set: BTreeSet<&str> = groups.iter().map(String::as_str).collect();
        let mut matched = Vec::new();
        for role in Role::ALL {
            let slug = role.as_str();
            if let Some(mapped_groups) = self.role_mapping.get(slug)
                && mapped_groups.iter().any(|g| group_set.contains(g.as_str()))
            {
                matched.push(slug.to_owned());
            }
        }
        matched
    }
}

/// Discovery metadata parsed from `{issuer}/.well-known/openid-configuration`.
#[derive(Debug, Clone, Deserialize)]
struct DiscoveryDocument {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    jwks_uri: String,
}

#[derive(Debug, Clone)]
struct CachedDiscovery {
    doc: DiscoveryDocument,
    fetched_at: Instant,
}

/// JSON Web Key Set returned from `jwks_uri`.
#[derive(Debug, Clone, Deserialize)]
struct JwkSet {
    keys: Vec<JwkKey>,
}

/// Single JSON Web Key entry.
#[derive(Debug, Clone, Deserialize)]
struct JwkKey {
    kty: String,
    #[serde(default)]
    kid: Option<String>,
    #[serde(default, rename = "use")]
    key_use: Option<String>,
    #[serde(default)]
    alg: Option<String>,
    #[serde(default)]
    n: Option<String>,
    #[serde(default)]
    e: Option<String>,
    #[serde(default)]
    crv: Option<String>,
    #[serde(default)]
    x: Option<String>,
    #[serde(default)]
    y: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedJwks {
    jwks_uri: String,
    keys: Vec<JwkKey>,
    fetched_at: Instant,
}

struct PendingTransaction {
    nonce: String,
    code_verifier: ZeroizingSecret,
    tx_cookie_hash: [u8; 32],
    return_to: Option<String>,
    expires_at: Instant,
}

struct PendingExchange {
    response: LoginResponse,
    expires_at: Instant,
}

/// Outcome of a verified OIDC callback before session minting.
#[derive(Debug, Clone)]
pub struct VerifiedOidcCallback {
    /// Verified user upsert payload derived from the ID token claims and group-to-role mapping.
    pub user_upsert: OidcUserUpsert,
    /// Raw group claims extracted from the ID token.
    pub groups: Vec<String>,
    /// Safe relative console path to restore after callback exchange, if requested.
    pub return_to: Option<String>,
}

/// Redirect details returned by [`OidcRuntime::begin_authorize`].
#[derive(Debug, Clone)]
pub struct OidcAuthorizeRedirect {
    /// Full IdP authorization URL to redirect the user-agent to.
    pub authorize_url: String,
    /// `Set-Cookie` header value binding the transaction to the initiating browser.
    pub set_cookie_header: String,
}

/// Runtime coordinator for OIDC discovery, JWKS caching, PKCE transactions, and exchange codes.
pub struct OidcRuntime {
    /// Validated startup OIDC configuration.
    pub config: OidcConfig,
    allow_loopback_endpoints: bool,
    http: reqwest::Client,
    discovery_cache: RwLock<Option<CachedDiscovery>>,
    jwks_cache: RwLock<Option<CachedJwks>>,
    pending_txs: Mutex<HashMap<String, PendingTransaction>>,
    pending_exchanges: Mutex<HashMap<String, PendingExchange>>,
}

#[derive(Debug)]
struct OidcDnsError(String);

impl fmt::Display for OidcDnsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl StdError for OidcDnsError {}

struct OidcSsrfResolver {
    policy: ProbePolicy,
}

impl Resolve for OidcSsrfResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let raw_host = name.as_str().to_owned();
        let policy = self.policy;
        Box::pin(async move {
            if let Err(reason) = validate_probe_hostname(&raw_host, policy) {
                return Err(Box::new(OidcDnsError(format!(
                    "OIDC target blocked by SSRF policy ({reason})"
                ))) as Box<dyn StdError + Send + Sync>);
            }
            let host = raw_host
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .unwrap_or(&raw_host);
            let resolved: Vec<SocketAddr> = match timeout(OIDC_DNS_TIMEOUT, lookup_host((host, 0)))
                .await
            {
                Ok(Ok(addrs)) => addrs.collect(),
                Ok(Err(err)) => {
                    return Err(Box::new(OidcDnsError(format!(
                        "OIDC DNS resolution failed ({})",
                        err.kind()
                    ))) as Box<dyn StdError + Send + Sync>);
                }
                Err(_) => {
                    return Err(
                        Box::new(OidcDnsError("OIDC DNS resolution timed out".to_owned()))
                            as Box<dyn StdError + Send + Sync>,
                    );
                }
            };
            if resolved.is_empty() {
                return Err(Box::new(OidcDnsError(
                    "OIDC DNS resolution returned no addresses".to_owned(),
                )) as Box<dyn StdError + Send + Sync>);
            }
            for addr in &resolved {
                if let Err(reason) = validate_probe_ip(addr.ip(), policy) {
                    return Err(Box::new(OidcDnsError(format!(
                        "OIDC resolved address blocked by SSRF policy ({reason})"
                    ))) as Box<dyn StdError + Send + Sync>);
                }
            }
            let addrs: Addrs = Box::new(resolved.into_iter());
            Ok(addrs)
        })
    }
}

impl OidcRuntime {
    /// Create a new [`OidcRuntime`] for the validated [`OidcConfig`].
    ///
    /// # Errors
    /// Returns an error if the outbound `reqwest::Client` cannot be constructed.
    pub fn new(config: OidcConfig) -> std::result::Result<Self, String> {
        let allow_loopback_endpoints = url_is_loopback(&config.issuer_url);
        let policy = ProbePolicy {
            allow_private_networks: true,
            allow_loopback: allow_loopback_endpoints,
        };
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .dns_resolver(Arc::new(OidcSsrfResolver { policy }))
            .build()
            .map_err(|err| format!("failed to construct OIDC HTTP client: {err}"))?;
        Ok(Self {
            config,
            allow_loopback_endpoints,
            http,
            discovery_cache: RwLock::new(None),
            jwks_cache: RwLock::new(None),
            pending_txs: Mutex::new(HashMap::new()),
            pending_exchanges: Mutex::new(HashMap::new()),
        })
    }

    /// Initiate an OIDC Authorization Code flow with PKCE (`S256`), `state`, `nonce`, and a
    /// browser-bound CSRF cookie.
    ///
    /// # Errors
    /// Returns [`ServerError`] if discovery fails, CSPRNG fails, or too many transactions are pending.
    pub async fn begin_authorize(&self, return_to: Option<&str>) -> Result<OidcAuthorizeRedirect> {
        let safe_return_to = sanitize_return_to(return_to);
        let discovery = self.get_discovery().await?;

        let state = random_base64url(32)?;
        let nonce = random_base64url(32)?;
        let code_verifier = random_base64url(32)?;
        let tx_cookie = random_base64url(32)?;
        let tx_cookie_hash = sha256_bytes(tx_cookie.as_bytes());
        let code_challenge = URL_SAFE_NO_PAD.encode(sha256_bytes(code_verifier.as_bytes()));

        let mut authorize_url =
            reqwest::Url::parse(&discovery.authorization_endpoint).map_err(|err| {
                ServerError::Internal(format!("invalid OIDC authorization_endpoint: {err}"))
            })?;
        {
            let mut pairs = authorize_url.query_pairs_mut();
            pairs.append_pair("response_type", "code");
            pairs.append_pair("client_id", &self.config.client_id);
            pairs.append_pair("redirect_uri", &self.config.redirect_url);
            pairs.append_pair("scope", &self.config.scopes.join(" "));
            pairs.append_pair("state", &state);
            pairs.append_pair("nonce", &nonce);
            pairs.append_pair("code_challenge", &code_challenge);
            pairs.append_pair("code_challenge_method", "S256");
        }

        {
            let mut guard = self
                .pending_txs
                .lock()
                .map_err(|_| ServerError::Internal("OIDC transaction lock poisoned".to_owned()))?;
            let now = Instant::now();
            guard.retain(|_, tx| tx.expires_at > now);
            if guard.len() >= MAX_PENDING_TRANSACTIONS {
                return Err(ServerError::TooManyRequests(
                    "too many pending OIDC sign-in transactions; retry shortly".to_owned(),
                ));
            }
            guard.insert(
                state,
                PendingTransaction {
                    nonce,
                    code_verifier: secret_string(code_verifier),
                    tx_cookie_hash,
                    return_to: safe_return_to,
                    expires_at: now + TRANSACTION_TTL,
                },
            );
        }

        let set_cookie_header = build_tx_cookie_header(&tx_cookie, self.config.cookie_secure, 600);
        Ok(OidcAuthorizeRedirect {
            authorize_url: authorize_url.into(),
            set_cookie_header,
        })
    }

    /// Validate the OIDC callback parameters (`state`, `code`, CSRF cookie), exchange the
    /// authorization code with PKCE `code_verifier`, verify the ID token signature against the
    /// issuer JWKS, validate standard OIDC claims (`iss`, `aud`, `exp`, `nbf`, `nonce`, `sub`),
    /// and map IdP groups to Unbak RBAC roles.
    ///
    /// # Errors
    /// Returns [`ServerError::Unauthorized`] for any invalid state, cookie, PKCE/token exchange
    /// rejection, signature failure, claim mismatch, or empty role mapping.
    pub async fn verify_callback(
        &self,
        code: &str,
        state: &str,
        tx_cookie: Option<&str>,
    ) -> Result<VerifiedOidcCallback> {
        if code.trim().is_empty() || state.trim().is_empty() {
            return Err(ServerError::Unauthorized(
                "missing OIDC authorization code or state".to_owned(),
            ));
        }

        let pending = {
            let mut guard = self
                .pending_txs
                .lock()
                .map_err(|_| ServerError::Internal("OIDC transaction lock poisoned".to_owned()))?;
            let now = Instant::now();
            guard.retain(|_, tx| tx.expires_at > now);
            guard.remove(state)
        }
        .ok_or_else(|| {
            ServerError::Unauthorized("invalid or expired OIDC state parameter".to_owned())
        })?;

        let cookie_val = tx_cookie.ok_or_else(|| {
            ServerError::Unauthorized("missing OIDC transaction cookie".to_owned())
        })?;
        let actual_cookie_hash = sha256_bytes(cookie_val.as_bytes());
        if !bool::from(actual_cookie_hash.ct_eq(&pending.tx_cookie_hash)) {
            return Err(ServerError::Unauthorized(
                "OIDC transaction cookie mismatch".to_owned(),
            ));
        }

        let discovery = self.get_discovery().await?;

        // Exchange authorization code + PKCE code_verifier at the IdP token endpoint.
        let mut form_encoder = reqwest::Url::parse("https://placeholder.invalid")
            .map_err(|_| ServerError::Internal("failed to initialize form encoder".to_owned()))?;
        {
            let mut pairs = form_encoder.query_pairs_mut();
            pairs.append_pair("grant_type", "authorization_code");
            pairs.append_pair("code", code);
            pairs.append_pair("redirect_uri", self.config.redirect_url.as_str());
            pairs.append_pair("client_id", self.config.client_id.as_str());
            pairs.append_pair(
                "client_secret",
                self.config.client_secret.expose_secret().as_str(),
            );
            pairs.append_pair(
                "code_verifier",
                pending.code_verifier.expose_secret().as_str(),
            );
        }
        let encoded_form = Zeroizing::new(form_encoder.query().unwrap_or_default().to_owned());

        let token_resp = self
            .http
            .post(&discovery.token_endpoint)
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(encoded_form.as_str().to_owned())
            .send()
            .await
            .map_err(|err| {
                ServerError::Unauthorized(format!("OIDC token exchange request failed: {err}"))
            })?;

        if !token_resp.status().is_success() {
            return Err(ServerError::Unauthorized(format!(
                "OIDC token endpoint rejected authorization code (HTTP {})",
                token_resp.status().as_u16()
            )));
        }

        let token_body: Value =
            read_bounded_json(token_resp, MAX_TOKEN_BODY_BYTES, "OIDC token").await?;

        let id_token = token_body
            .get("id_token")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ServerError::Unauthorized("OIDC token response did not include id_token".to_owned())
            })?;

        let claims = self
            .verify_id_token(id_token, &discovery.jwks_uri, &pending.nonce)
            .await?;

        let subject = claims
            .get("sub")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ServerError::Unauthorized("OIDC ID token missing non-empty `sub` claim".to_owned())
            })?
            .to_owned();

        let email = claims
            .get("email")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let preferred_username = claims
            .get("preferred_username")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let display_name = claims
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| preferred_username.clone())
            .or_else(|| email.clone())
            .unwrap_or_else(|| format!("SSO User ({subject})"));

        let groups = extract_groups_claim(&claims, &self.config.groups_claim);
        let mapped_roles = self.config.resolve_roles_for_groups(&groups);
        if mapped_roles.is_empty() {
            return Err(ServerError::Unauthorized(
                "no IdP groups matched any configured unbak RBAC role".to_owned(),
            ));
        }

        Ok(VerifiedOidcCallback {
            user_upsert: OidcUserUpsert {
                issuer: self.config.issuer_url.clone(),
                subject,
                preferred_username,
                display_name,
                email,
                roles: mapped_roles,
            },
            groups,
            return_to: pending.return_to,
        })
    }

    /// Store a minted [`LoginResponse`] behind a short-lived, single-use exchange code so raw
    /// `ML-DSA-65` bearer tokens never appear in redirect URLs or browser history.
    ///
    /// # Errors
    /// Returns [`ServerError`] if CSPRNG fails or the exchange store is saturated.
    pub fn store_exchange_code(&self, response: LoginResponse) -> Result<String> {
        let code = random_base64url(32)?;
        let mut guard = self
            .pending_exchanges
            .lock()
            .map_err(|_| ServerError::Internal("OIDC exchange lock poisoned".to_owned()))?;
        let now = Instant::now();
        guard.retain(|_, ex| ex.expires_at > now);
        if guard.len() >= MAX_PENDING_EXCHANGES {
            return Err(ServerError::TooManyRequests(
                "too many pending OIDC login exchanges; retry shortly".to_owned(),
            ));
        }
        guard.insert(
            code.clone(),
            PendingExchange {
                response,
                expires_at: now + EXCHANGE_CODE_TTL,
            },
        );
        Ok(code)
    }

    /// Atomically consume a single-use callback exchange code and return its [`LoginResponse`].
    ///
    /// # Errors
    /// Returns [`ServerError::Unauthorized`] if the code is missing, already used, or expired.
    pub fn consume_exchange_code(&self, code: &str) -> Result<LoginResponse> {
        let trimmed = code.trim();
        if trimmed.is_empty() {
            return Err(ServerError::Unauthorized(
                "missing OIDC exchange code".to_owned(),
            ));
        }
        let mut guard = self
            .pending_exchanges
            .lock()
            .map_err(|_| ServerError::Internal("OIDC exchange lock poisoned".to_owned()))?;
        let now = Instant::now();
        guard.retain(|_, ex| ex.expires_at > now);
        guard.remove(trimmed).map(|ex| ex.response).ok_or_else(|| {
            ServerError::Unauthorized("invalid or expired OIDC exchange code".to_owned())
        })
    }

    /// Build a `Set-Cookie` header that clears the OIDC transaction cookie.
    #[must_use]
    pub fn clear_tx_cookie_header(&self) -> String {
        build_tx_cookie_header("", self.config.cookie_secure, 0)
    }

    async fn get_discovery(&self) -> Result<DiscoveryDocument> {
        {
            let cached = self.discovery_cache.read().await;
            if let Some(entry) = cached.as_ref()
                && entry.fetched_at.elapsed() < METADATA_CACHE_TTL
            {
                return Ok(entry.doc.clone());
            }
        }

        let discovery_url = format!(
            "{}/.well-known/openid-configuration",
            self.config.issuer_url
        );
        let resp = self.http.get(&discovery_url).send().await.map_err(|err| {
            ServerError::Unauthorized(format!("OIDC discovery request failed: {err}"))
        })?;
        if !resp.status().is_success() {
            return Err(ServerError::Unauthorized(format!(
                "OIDC discovery endpoint returned HTTP {}",
                resp.status().as_u16()
            )));
        }
        let mut doc: DiscoveryDocument =
            read_bounded_json(resp, MAX_DISCOVERY_BODY_BYTES, "OIDC discovery").await?;

        if normalize_issuer(&doc.issuer) != self.config.issuer_url {
            return Err(ServerError::Unauthorized(
                "OIDC discovery issuer does not match configured UNBAK_OIDC_ISSUER_URL".to_owned(),
            ));
        }

        doc.authorization_endpoint = validate_oidc_url(
            "OIDC discovery authorization_endpoint",
            &doc.authorization_endpoint,
            false,
            self.allow_loopback_endpoints,
        )
        .map_err(ServerError::Unauthorized)?;
        doc.token_endpoint = validate_oidc_url(
            "OIDC discovery token_endpoint",
            &doc.token_endpoint,
            false,
            self.allow_loopback_endpoints,
        )
        .map_err(ServerError::Unauthorized)?;
        doc.jwks_uri = validate_oidc_url(
            "OIDC discovery jwks_uri",
            &doc.jwks_uri,
            false,
            self.allow_loopback_endpoints,
        )
        .map_err(ServerError::Unauthorized)?;

        let mut cached = self.discovery_cache.write().await;
        *cached = Some(CachedDiscovery {
            doc: doc.clone(),
            fetched_at: Instant::now(),
        });
        Ok(doc)
    }

    async fn get_jwks(&self, jwks_uri: &str, force_refresh: bool) -> Result<Vec<JwkKey>> {
        {
            let cached = self.jwks_cache.read().await;
            if let Some(entry) = cached.as_ref()
                && entry.jwks_uri == jwks_uri
            {
                let elapsed = entry.fetched_at.elapsed();
                if (!force_refresh && elapsed < METADATA_CACHE_TTL)
                    || (force_refresh && elapsed < JWKS_FORCE_REFRESH_COOLDOWN)
                {
                    return Ok(entry.keys.clone());
                }
            }
        }

        let resp =
            self.http.get(jwks_uri).send().await.map_err(|err| {
                ServerError::Unauthorized(format!("OIDC JWKS fetch failed: {err}"))
            })?;
        if !resp.status().is_success() {
            return Err(ServerError::Unauthorized(format!(
                "OIDC JWKS endpoint returned HTTP {}",
                resp.status().as_u16()
            )));
        }
        let set: JwkSet = read_bounded_json(resp, MAX_JWKS_BODY_BYTES, "OIDC JWKS").await?;

        let mut cached = self.jwks_cache.write().await;
        *cached = Some(CachedJwks {
            jwks_uri: jwks_uri.to_owned(),
            keys: set.keys.clone(),
            fetched_at: Instant::now(),
        });
        Ok(set.keys)
    }

    async fn verify_id_token(
        &self,
        id_token: &str,
        jwks_uri: &str,
        expected_nonce: &str,
    ) -> Result<Value> {
        let mut parts = id_token.split('.');
        let (Some(header_b64), Some(payload_b64), Some(sig_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(ServerError::Unauthorized(
                "malformed OIDC ID token JWT structure".to_owned(),
            ));
        };

        let header_bytes = URL_SAFE_NO_PAD.decode(header_b64).map_err(|_| {
            ServerError::Unauthorized("invalid base64url in OIDC ID token header".to_owned())
        })?;
        let header: Value = serde_json::from_slice(&header_bytes).map_err(|_| {
            ServerError::Unauthorized("invalid JSON in OIDC ID token header".to_owned())
        })?;

        let alg = header.get("alg").and_then(Value::as_str).ok_or_else(|| {
            ServerError::Unauthorized("OIDC ID token header missing `alg`".to_owned())
        })?;
        if !is_supported_jws_alg(alg) {
            return Err(ServerError::Unauthorized(format!(
                "unsupported OIDC ID token signature algorithm `{alg}`"
            )));
        }
        let kid = header.get("kid").and_then(Value::as_str);

        let signing_input = format!("{header_b64}.{payload_b64}");
        let signature_bytes = URL_SAFE_NO_PAD.decode(sig_b64).map_err(|_| {
            ServerError::Unauthorized("invalid base64url in OIDC ID token signature".to_owned())
        })?;

        let keys = self.get_jwks(jwks_uri, false).await?;
        let verified = verify_signature_against_jwks(
            &keys,
            alg,
            kid,
            signing_input.as_bytes(),
            &signature_bytes,
        );
        if !verified {
            // Refresh JWKS once on verification failure to handle IdP key rotation.
            let refreshed_keys = self.get_jwks(jwks_uri, true).await?;
            if !verify_signature_against_jwks(
                &refreshed_keys,
                alg,
                kid,
                signing_input.as_bytes(),
                &signature_bytes,
            ) {
                return Err(ServerError::Unauthorized(
                    "OIDC ID token signature verification failed".to_owned(),
                ));
            }
        }

        let payload_bytes = URL_SAFE_NO_PAD.decode(payload_b64).map_err(|_| {
            ServerError::Unauthorized("invalid base64url in OIDC ID token payload".to_owned())
        })?;
        let claims: Value = serde_json::from_slice(&payload_bytes).map_err(|_| {
            ServerError::Unauthorized("invalid JSON in OIDC ID token payload".to_owned())
        })?;

        validate_id_token_claims(
            &claims,
            &self.config.issuer_url,
            &self.config.client_id,
            expected_nonce,
            Timestamp::now().as_second(),
        )?;

        Ok(claims)
    }
}

/// Extract a named cookie value from a raw HTTP `Cookie` header string.
#[must_use]
pub fn extract_cookie_value<'a>(cookie_header: &'a str, name: &str) -> Option<&'a str> {
    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=')
            && k.trim() == name
        {
            return Some(v.trim());
        }
    }
    None
}

/// Sanitize an optional relative console `return_to` path to prevent open redirects.
#[must_use]
pub fn sanitize_return_to(raw: Option<&str>) -> Option<String> {
    let value = raw?.trim();
    if value.is_empty()
        || value.len() > MAX_RETURN_TO_LEN
        || !value.starts_with('/')
        || value.starts_with("//")
        || value.contains('\\')
        || value.bytes().any(|b| b <= 0x1f || b == 0x7f)
    {
        return None;
    }
    Some(value.to_owned())
}

fn build_tx_cookie_header(value: &str, secure: bool, max_age: u64) -> String {
    let mut header = format!(
        "{OIDC_TX_COOKIE_NAME}={value}; HttpOnly; SameSite=Lax; Path=/api/auth/oidc; Max-Age={max_age}"
    );
    if secure {
        header.push_str("; Secure");
    }
    header
}

fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(input);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn random_base64url(num_bytes: usize) -> Result<String> {
    let mut buf = Zeroizing::new(vec![0u8; num_bytes]);
    getrandom::fill(&mut buf)
        .map_err(|err| ServerError::Internal(format!("OS CSPRNG failed for OIDC token: {err}")))?;
    Ok(URL_SAFE_NO_PAD.encode(buf.as_slice()))
}

fn is_supported_jws_alg(alg: &str) -> bool {
    matches!(
        alg,
        "RS256" | "RS384" | "RS512" | "PS256" | "PS384" | "PS512" | "ES256" | "ES384" | "EdDSA"
    )
}

fn verify_signature_against_jwks(
    keys: &[JwkKey],
    alg: &str,
    kid: Option<&str>,
    signing_input: &[u8],
    signature: &[u8],
) -> bool {
    let candidates = keys.iter().filter(|k| {
        if let Some(use_val) = k.key_use.as_deref()
            && use_val != "sig"
        {
            return false;
        }
        if let Some(key_alg) = k.alg.as_deref()
            && key_alg != alg
        {
            return false;
        }
        if let Some(expected_kid) = kid {
            return k.kid.as_deref() == Some(expected_kid);
        }
        true
    });

    for key in candidates {
        if verify_jws_with_jwk(key, alg, signing_input, signature) {
            return true;
        }
    }
    false
}

fn verify_jws_with_jwk(key: &JwkKey, alg: &str, signing_input: &[u8], signature: &[u8]) -> bool {
    match alg {
        "RS256" | "RS384" | "RS512" | "PS256" | "PS384" | "PS512" => {
            if key.kty != "RSA" {
                return false;
            }
            let (Some(n_b64), Some(e_b64)) = (key.n.as_deref(), key.e.as_deref()) else {
                return false;
            };
            let (Ok(n), Ok(e)) = (URL_SAFE_NO_PAD.decode(n_b64), URL_SAFE_NO_PAD.decode(e_b64))
            else {
                return false;
            };
            let verifier = match alg {
                "RS256" => &RSA_PKCS1_2048_8192_SHA256,
                "RS384" => &RSA_PKCS1_2048_8192_SHA384,
                "RS512" => &RSA_PKCS1_2048_8192_SHA512,
                "PS256" => &RSA_PSS_2048_8192_SHA256,
                "PS384" => &RSA_PSS_2048_8192_SHA384,
                "PS512" => &RSA_PSS_2048_8192_SHA512,
                _ => return false,
            };
            PublicKeyComponents { n, e }
                .verify(verifier, signing_input, signature)
                .is_ok()
        }
        "ES256" | "ES384" => {
            if key.kty != "EC" {
                return false;
            }
            let (expected_crv, coord_len, verifier): (
                &str,
                usize,
                &dyn aws_lc_rs::signature::VerificationAlgorithm,
            ) = match alg {
                "ES256" => ("P-256", 32, &ECDSA_P256_SHA256_FIXED),
                "ES384" => ("P-384", 48, &ECDSA_P384_SHA384_FIXED),
                _ => return false,
            };
            if key.crv.as_deref() != Some(expected_crv) {
                return false;
            }
            let (Some(x_b64), Some(y_b64)) = (key.x.as_deref(), key.y.as_deref()) else {
                return false;
            };
            let (Ok(x), Ok(y)) = (URL_SAFE_NO_PAD.decode(x_b64), URL_SAFE_NO_PAD.decode(y_b64))
            else {
                return false;
            };
            if x.len() > coord_len || y.len() > coord_len {
                return false;
            }
            let mut uncompressed = Vec::with_capacity(1 + coord_len * 2);
            uncompressed.push(0x04);
            uncompressed.extend(std::iter::repeat_n(0u8, coord_len - x.len()));
            uncompressed.extend_from_slice(&x);
            uncompressed.extend(std::iter::repeat_n(0u8, coord_len - y.len()));
            uncompressed.extend_from_slice(&y);
            UnparsedPublicKey::new(verifier, uncompressed)
                .verify(signing_input, signature)
                .is_ok()
        }
        "EdDSA" => {
            if key.kty != "OKP" || key.crv.as_deref() != Some("Ed25519") {
                return false;
            }
            let Some(x_b64) = key.x.as_deref() else {
                return false;
            };
            let Ok(x) = URL_SAFE_NO_PAD.decode(x_b64) else {
                return false;
            };
            UnparsedPublicKey::new(&ED25519, x)
                .verify(signing_input, signature)
                .is_ok()
        }
        _ => false,
    }
}

fn validate_id_token_claims(
    claims: &Value,
    expected_issuer: &str,
    expected_client_id: &str,
    expected_nonce: &str,
    now_secs: i64,
) -> Result<()> {
    let iss = claims
        .get("iss")
        .and_then(Value::as_str)
        .ok_or_else(|| ServerError::Unauthorized("OIDC ID token missing `iss` claim".to_owned()))?;
    if normalize_issuer(iss) != expected_issuer {
        return Err(ServerError::Unauthorized(
            "OIDC ID token `iss` claim does not match configured issuer".to_owned(),
        ));
    }

    let (aud_matches, multi_aud) = match claims.get("aud") {
        Some(Value::String(s)) => (s == expected_client_id, false),
        Some(Value::Array(arr)) => (
            arr.iter().any(|v| v.as_str() == Some(expected_client_id)),
            arr.len() > 1,
        ),
        _ => (false, false),
    };
    if !aud_matches {
        return Err(ServerError::Unauthorized(
            "OIDC ID token `aud` claim does not match configured client ID".to_owned(),
        ));
    }

    match claims.get("azp") {
        Some(Value::String(azp)) => {
            if azp != expected_client_id {
                return Err(ServerError::Unauthorized(
                    "OIDC ID token `azp` claim does not match configured client ID".to_owned(),
                ));
            }
        }
        Some(_) => {
            return Err(ServerError::Unauthorized(
                "OIDC ID token `azp` claim must be a string".to_owned(),
            ));
        }
        None if multi_aud => {
            return Err(ServerError::Unauthorized(
                "OIDC ID token with multiple `aud` values must include `azp` claim".to_owned(),
            ));
        }
        None => {}
    }

    let exp = claims
        .get("exp")
        .and_then(Value::as_i64)
        .ok_or_else(|| ServerError::Unauthorized("OIDC ID token missing `exp` claim".to_owned()))?;
    if now_secs > exp.saturating_add(JWT_CLOCK_SKEW_SECS) {
        return Err(ServerError::Unauthorized(
            "OIDC ID token has expired".to_owned(),
        ));
    }

    if let Some(nbf) = claims.get("nbf").and_then(Value::as_i64)
        && now_secs < nbf.saturating_sub(JWT_CLOCK_SKEW_SECS)
    {
        return Err(ServerError::Unauthorized(
            "OIDC ID token is not yet valid (`nbf`)".to_owned(),
        ));
    }

    let nonce = claims.get("nonce").and_then(Value::as_str).ok_or_else(|| {
        ServerError::Unauthorized("OIDC ID token missing `nonce` claim".to_owned())
    })?;
    if !bool::from(nonce.as_bytes().ct_eq(expected_nonce.as_bytes())) {
        return Err(ServerError::Unauthorized(
            "OIDC ID token `nonce` mismatch".to_owned(),
        ));
    }

    Ok(())
}

fn extract_groups_claim(claims: &Value, claim_name: &str) -> Vec<String> {
    match claims.get(claim_name) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect(),
        Some(Value::String(single)) if !single.trim().is_empty() => {
            vec![single.trim().to_owned()]
        }
        _ => Vec::new(),
    }
}

fn require_non_empty_utf8(
    name: &str,
    raw: Option<&std::ffi::OsStr>,
) -> std::result::Result<String, String> {
    let os = raw.ok_or_else(|| format!("{name} is required when UNBAK_OIDC_ENABLED=true"))?;
    let s = os
        .to_str()
        .ok_or_else(|| format!("{name} must be valid UTF-8"))?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err(format!(
            "{name} must not be empty when UNBAK_OIDC_ENABLED=true"
        ));
    }
    Ok(trimmed.to_owned())
}

fn optional_non_empty_utf8(
    name: &str,
    raw: Option<&std::ffi::OsStr>,
) -> std::result::Result<Option<String>, String> {
    let Some(os) = raw else {
        return Ok(None);
    };
    let s = os
        .to_str()
        .ok_or_else(|| format!("{name} must be valid UTF-8"))?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    Ok(Some(trimmed.to_owned()))
}

fn parse_optional_bool(
    name: &str,
    raw: Option<&std::ffi::OsStr>,
    default: bool,
) -> std::result::Result<bool, String> {
    let Some(val) = optional_non_empty_utf8(name, raw)? else {
        return Ok(default);
    };
    match val.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" => Ok(true),
        "false" | "0" | "no" => Ok(false),
        _ => Err(format!(
            "{name} must be a boolean (`true` or `false`), got `{val}`"
        )),
    }
}

fn parse_session_ttl_hours(
    name: &str,
    raw: Option<&std::ffi::OsStr>,
) -> std::result::Result<u64, String> {
    let Some(val) = optional_non_empty_utf8(name, raw)? else {
        return Ok(DEFAULT_OIDC_SESSION_TTL_HOURS);
    };
    let parsed: u64 = val.parse().map_err(|_| {
        format!("{name} must be a positive integer in 1..={MAX_OIDC_SESSION_TTL_HOURS}")
    })?;
    if !(1..=MAX_OIDC_SESSION_TTL_HOURS).contains(&parsed) {
        return Err(format!(
            "{name} must be between 1 and {MAX_OIDC_SESSION_TTL_HOURS} hours, got {parsed}"
        ));
    }
    Ok(parsed)
}

async fn read_bounded_json<T: DeserializeOwned>(
    mut resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<T> {
    if let Some(len) = resp.content_length()
        && len > u64::try_from(max_bytes).unwrap_or(u64::MAX)
    {
        return Err(ServerError::Unauthorized(format!(
            "{label} response exceeded {max_bytes} byte limit"
        )));
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|err| {
        ServerError::Unauthorized(format!("failed reading {label} response body: {err}"))
    })? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(ServerError::Unauthorized(format!(
                "{label} response exceeded {max_bytes} byte limit"
            )));
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).map_err(|err| {
        ServerError::Unauthorized(format!("invalid JSON in {label} response: {err}"))
    })
}

fn load_oidc_client_secret(
    raw_env: Option<&std::ffi::OsStr>,
    raw_file: Option<&std::ffi::OsStr>,
) -> std::result::Result<ZeroizingSecret, String> {
    let env_val = optional_non_empty_utf8("UNBAK_OIDC_CLIENT_SECRET", raw_env)?;
    let file_path = optional_non_empty_utf8("UNBAK_OIDC_CLIENT_SECRET_FILE", raw_file)?;

    match (env_val, file_path) {
        (Some(_), Some(_)) => Err(
            "set only one of UNBAK_OIDC_CLIENT_SECRET or UNBAK_OIDC_CLIENT_SECRET_FILE, not both"
                .to_owned(),
        ),
        (Some(secret), None) => Ok(secret_string(secret)),
        (None, Some(path)) => {
            let meta = std::fs::metadata(&path).map_err(|err| {
                format!("failed to read UNBAK_OIDC_CLIENT_SECRET_FILE `{path}`: {err}")
            })?;
            if meta.len() > MAX_CLIENT_SECRET_FILE_BYTES {
                return Err(format!(
                    "UNBAK_OIDC_CLIENT_SECRET_FILE `{path}` exceeds {MAX_CLIENT_SECRET_FILE_BYTES} bytes"
                ));
            }
            let raw = Zeroizing::new(std::fs::read_to_string(&path).map_err(|err| {
                format!("failed to read UNBAK_OIDC_CLIENT_SECRET_FILE `{path}`: {err}")
            })?);
            let trimmed = raw.trim_end_matches(['\r', '\n']);
            if trimmed.trim().is_empty() {
                return Err(format!(
                    "UNBAK_OIDC_CLIENT_SECRET_FILE `{path}` must not be empty"
                ));
            }
            Ok(secret_string(trimmed.to_owned()))
        }
        (None, None) => Err(
            "UNBAK_OIDC_CLIENT_SECRET (or UNBAK_OIDC_CLIENT_SECRET_FILE) is required when UNBAK_OIDC_ENABLED=true"
                .to_owned(),
        ),
    }
}

fn host_is_loopback(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(|c| c == '[' || c == ']')
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn url_is_loopback(raw: &str) -> bool {
    reqwest::Url::parse(raw)
        .ok()
        .and_then(|u| u.host_str().map(host_is_loopback))
        .unwrap_or(false)
}

fn validate_oidc_url(
    name: &str,
    raw: &str,
    strip_trailing_slash: bool,
    allow_loopback: bool,
) -> std::result::Result<String, String> {
    let parsed =
        reqwest::Url::parse(raw).map_err(|err| format!("{name} must be a valid URL: {err}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(format!("{name} must not contain userinfo credentials"));
    }
    if parsed.fragment().is_some() || parsed.query().is_some() {
        return Err(format!(
            "{name} must not contain query parameters or fragments"
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("{name} must include a hostname"))?;
    let is_loopback = host_is_loopback(host);

    let policy = ProbePolicy {
        allow_private_networks: true,
        allow_loopback,
    };
    validate_probe_hostname(host, policy)
        .map_err(|reason| format!("{name} host `{host}` is disallowed ({reason})"))?;

    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback && allow_loopback => {}
        "http" => {
            return Err(format!(
                "{name} must use https:// for non-loopback hosts (got `{raw}`)"
            ));
        }
        other => {
            return Err(format!(
                "{name} must use https:// (or http:// for loopback tests), got scheme `{other}`"
            ));
        }
    }

    let formatted = parsed.to_string();
    if strip_trailing_slash {
        Ok(normalize_issuer(&formatted))
    } else {
        Ok(formatted)
    }
}

fn normalize_issuer(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_owned()
}

fn derive_provider_label(issuer_url: &str) -> String {
    let Ok(parsed) = reqwest::Url::parse(issuer_url) else {
        return "Corporate SSO".to_owned();
    };
    let Some(host) = parsed.host_str() else {
        return "Corporate SSO".to_owned();
    };
    let lower = host.to_ascii_lowercase();
    if lower.contains("okta.com") || lower.contains("oktapreview.com") || lower.contains("okta") {
        "Okta".to_owned()
    } else if lower.contains("microsoftonline.com")
        || lower.contains("windows.net")
        || lower.contains("entra")
    {
        "Microsoft Entra ID".to_owned()
    } else if lower.contains("accounts.google.com") {
        "Google".to_owned()
    } else if lower.contains("auth0.com") {
        "Auth0".to_owned()
    } else if lower.contains("onelogin.com") {
        "OneLogin".to_owned()
    } else if lower == "127.0.0.1" || lower == "localhost" || lower == "[::1]" {
        "OIDC".to_owned()
    } else {
        host.to_owned()
    }
}

fn parse_role_mapping_json(
    raw: &str,
) -> std::result::Result<BTreeMap<String, Vec<String>>, String> {
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|err| format!("UNBAK_OIDC_ROLE_MAPPING_JSON must be valid JSON: {err}"))?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| "UNBAK_OIDC_ROLE_MAPPING_JSON must be a JSON object".to_owned())?;

    let mut canonical: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (raw_role, groups_val) in obj {
        let role_slug = match raw_role.trim() {
            "viewer" => Role::Viewer.as_str(),
            "steward" | "data_steward" => Role::DataSteward.as_str(),
            "approver" => Role::Approver.as_str(),
            "operator" => Role::Operator.as_str(),
            "admin" => Role::Admin.as_str(),
            other => {
                return Err(format!(
                    "UNBAK_OIDC_ROLE_MAPPING_JSON contains unknown role `{other}` (expected viewer, data_steward/steward, approver, operator, or admin)"
                ));
            }
        };
        let arr = groups_val.as_array().ok_or_else(|| {
            format!("UNBAK_OIDC_ROLE_MAPPING_JSON role `{raw_role}` must map to an array of group strings")
        })?;
        let entry = canonical.entry(role_slug.to_owned()).or_default();
        for item in arr {
            let group = item.as_str().ok_or_else(|| {
                format!("UNBAK_OIDC_ROLE_MAPPING_JSON role `{raw_role}` must contain only strings")
            })?;
            let trimmed = group.trim();
            if trimmed.is_empty() {
                return Err(format!(
                    "UNBAK_OIDC_ROLE_MAPPING_JSON role `{raw_role}` contains an empty group name"
                ));
            }
            entry.insert(trimmed.to_owned());
        }
    }

    Ok(canonical
        .into_iter()
        .map(|(role, groups)| (role, groups.into_iter().collect()))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_env() -> OidcEnvInput {
        OidcEnvInput {
            enabled: Some(OsString::from("true")),
            issuer_url: Some(OsString::from("https://corp.okta.com/oauth2/default/")),
            client_id: Some(OsString::from("unbak-client")),
            client_secret: Some(OsString::from("super-secret-value")),
            client_secret_file: None,
            redirect_url: Some(OsString::from(
                "https://unbak.example.com/api/auth/oidc/callback",
            )),
            scopes: Some(OsString::from("openid profile email groups")),
            groups_claim: Some(OsString::from("groups")),
            role_mapping_json: Some(OsString::from(
                r#"{"viewer":["unbak-viewers"],"steward":["unbak-stewards"],"admin":["unbak-admins"]}"#,
            )),
            cookie_secure: Some(OsString::from("true")),
            legacy_cookie_secure: None,
            session_ttl_hours: Some(OsString::from("8")),
            legacy_session_ttl_hours: None,
            require_sso_auth: Some(OsString::from("false")),
        }
    }

    #[test]
    fn from_env_input_disabled_returns_none() {
        let env = OidcEnvInput::default();
        assert!(
            OidcConfig::from_env_input(&env)
                .expect("disabled ok")
                .is_none()
        );
    }

    #[test]
    fn from_env_input_valid_normalizes_issuer_roles_and_redacts_secret() {
        let cfg = OidcConfig::from_env_input(&valid_env())
            .expect("valid config")
            .expect("enabled");
        assert_eq!(cfg.issuer_url, "https://corp.okta.com/oauth2/default");
        assert_eq!(cfg.provider_label, "Okta");
        assert_eq!(
            cfg.role_mapping.get("data_steward"),
            Some(&vec!["unbak-stewards".to_owned()])
        );
        let debug_str = format!("{cfg:?}");
        assert!(!debug_str.contains("super-secret-value"));
        assert!(debug_str.contains("<redacted>"));
    }

    #[test]
    fn from_env_input_fails_closed_on_missing_or_malformed_values() {
        let mut missing_secret = valid_env();
        missing_secret.client_secret = None;
        assert!(OidcConfig::from_env_input(&missing_secret).is_err());

        let mut bad_json = valid_env();
        bad_json.role_mapping_json = Some(OsString::from("{not-json"));
        assert!(OidcConfig::from_env_input(&bad_json).is_err());

        let mut bad_role = valid_env();
        bad_role.role_mapping_json = Some(OsString::from(r#"{"superadmin":["g"]}"#));
        assert!(OidcConfig::from_env_input(&bad_role).is_err());

        let mut http_remote = valid_env();
        http_remote.issuer_url = Some(OsString::from("http://idp.example.com"));
        assert!(OidcConfig::from_env_input(&http_remote).is_err());

        let mut missing_openid_scope = valid_env();
        missing_openid_scope.scopes = Some(OsString::from("profile email"));
        assert!(OidcConfig::from_env_input(&missing_openid_scope).is_err());
    }

    #[test]
    fn sanitize_return_to_blocks_open_redirects() {
        assert_eq!(
            sanitize_return_to(Some("/pipelines?runId=123")),
            Some("/pipelines?runId=123".to_owned())
        );
        assert_eq!(sanitize_return_to(Some("//evil.example.com")), None);
        assert_eq!(sanitize_return_to(Some("https://evil.example.com")), None);
        assert_eq!(sanitize_return_to(Some("/ok\r\nSet-Cookie: a=b")), None);
    }

    #[test]
    fn validate_oidc_url_blocks_ssrf_and_malformed_discovery_endpoints() {
        assert!(
            validate_oidc_url("jwks_uri", "https://idp.example.com/jwks", false, false).is_ok()
        );
        assert!(validate_oidc_url("jwks_uri", "http://127.0.0.1:8080/jwks", false, true).is_ok());
        assert!(validate_oidc_url("jwks_uri", "http://127.0.0.1:8080/jwks", false, false).is_err());
        assert!(
            validate_oidc_url(
                "token_endpoint",
                "https://169.254.169.254/latest/meta-data",
                false,
                true
            )
            .is_err()
        );
        assert!(
            validate_oidc_url(
                "token_endpoint",
                "https://metadata.google.internal/computeMetadata/v1/",
                false,
                true
            )
            .is_err()
        );
        assert!(
            validate_oidc_url(
                "authorization_endpoint",
                "https://user:pass@idp.example.com/auth",
                false,
                false
            )
            .is_err()
        );
        assert!(
            validate_oidc_url(
                "authorization_endpoint",
                "https://idp.example.com/auth?foo=bar",
                false,
                false
            )
            .is_err()
        );
    }

    #[test]
    fn validate_id_token_claims_enforces_oidc_azp_rules() {
        let now = 1_700_000_000i64;
        let base = |aud: Value, azp: Option<Value>| {
            let mut obj = serde_json::json!({
                "iss": "https://idp.example.com",
                "aud": aud,
                "exp": now + 300,
                "nonce": "nonce-123",
            });
            if let Some(val) = azp {
                obj["azp"] = val;
            }
            obj
        };

        // Single aud without azp -> valid
        assert!(
            validate_id_token_claims(
                &base(serde_json::json!("client-a"), None),
                "https://idp.example.com",
                "client-a",
                "nonce-123",
                now
            )
            .is_ok()
        );

        // Single aud with matching azp -> valid
        assert!(
            validate_id_token_claims(
                &base(
                    serde_json::json!("client-a"),
                    Some(serde_json::json!("client-a"))
                ),
                "https://idp.example.com",
                "client-a",
                "nonce-123",
                now
            )
            .is_ok()
        );

        // Single aud with mismatched azp -> rejected
        assert!(
            validate_id_token_claims(
                &base(
                    serde_json::json!("client-a"),
                    Some(serde_json::json!("client-other"))
                ),
                "https://idp.example.com",
                "client-a",
                "nonce-123",
                now
            )
            .is_err()
        );

        // Multiple aud without azp -> rejected
        assert!(
            validate_id_token_claims(
                &base(serde_json::json!(["client-a", "client-b"]), None),
                "https://idp.example.com",
                "client-a",
                "nonce-123",
                now
            )
            .is_err()
        );

        // Multiple aud with matching azp -> valid
        assert!(
            validate_id_token_claims(
                &base(
                    serde_json::json!(["client-a", "client-b"]),
                    Some(serde_json::json!("client-a"))
                ),
                "https://idp.example.com",
                "client-a",
                "nonce-123",
                now
            )
            .is_ok()
        );

        // Multiple aud with mismatched azp -> rejected
        assert!(
            validate_id_token_claims(
                &base(
                    serde_json::json!(["client-a", "client-b"]),
                    Some(serde_json::json!("client-b"))
                ),
                "https://idp.example.com",
                "client-a",
                "nonce-123",
                now
            )
            .is_err()
        );
    }

    #[test]
    fn from_env_input_supports_client_secret_file_and_rejects_ambiguous_dual_config() {
        let secret_path = std::env::temp_dir().join(format!(
            "unbak-oidc-secret-test-{}.txt",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&secret_path, "file-secret-value\n").expect("write secret");

        let mut env = valid_env();
        env.client_secret = None;
        env.client_secret_file = Some(secret_path.as_os_str().to_os_string());
        let cfg = OidcConfig::from_env_input(&env)
            .expect("valid file secret")
            .expect("enabled");
        assert_eq!(
            cfg.client_secret.expose_secret().as_str(),
            "file-secret-value"
        );

        // Setting both env var and file must fail closed.
        let mut both = valid_env();
        both.client_secret_file = Some(secret_path.as_os_str().to_os_string());
        assert!(OidcConfig::from_env_input(&both).is_err());

        let _ = std::fs::remove_file(&secret_path);
    }
}
