//! Local Argon2id password authentication, SHA-256 hashed & NIST FIPS 204 `ML-DSA-65` signed
//! bearer tokens, granular deny-by-default RBAC permissions, and four-eyes approval enforcement.

use std::collections::BTreeSet;
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex, OnceLock};

use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use argon2::{Algorithm, Argon2, Params, Version};
use axum::extract::FromRequestParts;
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;
use unbak_core::{Sensitive, Zeroizing};
use unbak_keys::{MlDsa65Keypair, PQC_SIG_ALGORITHM, PQC_TOKEN_SIG_CONTEXT, verify_ml_dsa_65_b64};
use uuid::Uuid;

use crate::api::AppState;
use crate::error::{Result, ServerError};
use crate::models::{
    Permission, PermissionEffect, PermissionOverride, PqcKeySummary, Role, UserProfile,
};

/// Redacted, automatically zeroized string buffer for passwords, bearer tokens, and secret hashes.
pub type ZeroizingSecret = Sensitive<Zeroizing<String>>;

/// Wrap a sensitive string inside [`Sensitive`]<[`Zeroizing`]<[`String`]>>.
pub fn secret_string(value: impl Into<String>) -> ZeroizingSecret {
    Sensitive::new(Zeroizing::new(value.into()))
}

/// Legacy opaque bearer token prefix so static scanners can identify leaked tokens.
pub const TOKEN_PREFIX: &str = "unbak_tok_";

/// Post-quantum (`ML-DSA-65` signed) bearer token prefix.
pub const PQC_TOKEN_PREFIX: &str = "unbak_pqt_";

/// Compute effective permissions under deny-by-default resolution (`(role_perms U grants) \ denies`).
///
/// Explicit `deny` overrides unconditionally win over role permissions and `grant` overrides
/// (ADR 0006 & ADR 0012).
pub fn resolve_effective_permissions(
    role_permissions: impl IntoIterator<Item = Permission>,
    overrides: &[PermissionOverride],
) -> Vec<Permission> {
    let mut allowed: BTreeSet<Permission> = role_permissions.into_iter().collect();
    for ov in overrides {
        if ov.effect == PermissionEffect::Grant {
            allowed.insert(ov.permission);
        }
    }
    for ov in overrides {
        if ov.effect == PermissionEffect::Deny {
            allowed.remove(&ov.permission);
        }
    }
    allowed.into_iter().collect()
}

/// Authenticated caller extracted from `Authorization: Bearer <token>`.
#[derive(Debug, Clone)]
pub struct AuthUser {
    /// Authenticated user profile including all assigned roles and resolved effective permissions.
    pub profile: UserProfile,
}

impl AuthUser {
    /// User UUID.
    pub fn id(&self) -> Uuid {
        self.profile.id
    }

    /// Returns `true` if the user holds the built-in `role`.
    pub fn has_role(&self, role: Role) -> bool {
        self.has_role_name(role.as_str())
    }

    /// Returns `true` if the user holds the role slug `role_name`.
    pub fn has_role_name(&self, role_name: &str) -> bool {
        self.profile.roles.iter().any(|r| r == role_name)
    }

    /// Returns `true` if the user holds at least one built-in role in `allowed`.
    pub fn has_any_role(&self, allowed: &[Role]) -> bool {
        allowed.iter().any(|r| self.has_role(*r))
    }

    /// Returns `true` if the user's resolved effective permission set includes `perm`.
    pub fn has_permission(&self, perm: Permission) -> bool {
        self.profile.permissions.contains(&perm)
    }

    /// Returns `true` if the user holds at least one permission in `allowed`.
    pub fn has_any_permission(&self, allowed: &[Permission]) -> bool {
        allowed.iter().any(|p| self.has_permission(*p))
    }

    /// Primary role label for audit logging (prefers highest-privilege built-in role, then custom).
    pub fn primary_role_label(&self) -> String {
        for role in [
            Role::Admin,
            Role::Approver,
            Role::Operator,
            Role::DataSteward,
            Role::Viewer,
        ] {
            if self.has_role(role) {
                return role.as_str().to_owned();
            }
        }
        self.profile
            .roles
            .first()
            .cloned()
            .unwrap_or_else(|| "viewer".to_owned())
    }

    /// Enforce that the caller holds `perm`.
    ///
    /// # Errors
    /// Returns [`ServerError::Forbidden`] naming the missing permission.
    pub fn require_permission(&self, perm: Permission) -> Result<()> {
        if self.has_permission(perm) {
            Ok(())
        } else {
            Err(ServerError::Forbidden(format!(
                "endpoint requires permission `{}`",
                perm.as_str()
            )))
        }
    }

    /// Enforce that the caller holds at least one permission in `allowed`.
    ///
    /// # Errors
    /// Returns [`ServerError::Forbidden`] if none of `allowed` are present.
    pub fn require_any_permission(&self, allowed: &[Permission]) -> Result<()> {
        if self.has_any_permission(allowed) {
            Ok(())
        } else {
            let names: Vec<&'static str> = allowed.iter().map(|p| p.as_str()).collect();
            Err(ServerError::Forbidden(format!(
                "endpoint requires one of permissions [{}]",
                names.join(", ")
            )))
        }
    }

    /// Enforce that the caller holds at least one built-in role in `allowed`.
    ///
    /// # Errors
    /// Returns [`ServerError::Forbidden`] if none of `allowed` are assigned.
    pub fn require_any_role(&self, allowed: &[Role]) -> Result<()> {
        if self.has_any_role(allowed) {
            Ok(())
        } else {
            let names: Vec<&'static str> = allowed.iter().map(|r| r.as_str()).collect();
            Err(ServerError::Forbidden(format!(
                "endpoint requires one of roles [{}]",
                names.join(", ")
            )))
        }
    }
}

async fn authenticate_secret_hash_only(
    store: &dyn crate::store::MetadataStore,
    token: &ZeroizingSecret,
) -> Result<UserProfile> {
    let token_hash = hash_bearer_token(token);
    let profile = store.authenticate_token(&token_hash).await?;
    if !profile.active {
        return Err(ServerError::Unauthorized(
            "invalid or expired bearer token".to_owned(),
        ));
    }
    Ok(profile)
}

/// Verify a raw bearer token against [`crate::store::MetadataStore`] using only its SHA-256 hash
/// and live user status, without re-running `ML-DSA-65` signature verification.
///
/// Intended for high-frequency WebSocket keepalive revocation/permission re-checks within a short
/// cooldown window after the connection has already passed full cryptographic authentication.
///
/// # Errors
/// Returns [`ServerError::Unauthorized`] if the token is empty, unknown, revoked, expired, or
/// belongs to a deactivated user.
pub(crate) async fn authenticate_bearer_token_hash_only(
    store: &dyn crate::store::MetadataStore,
    raw_token: &str,
) -> Result<AuthUser> {
    if raw_token.is_empty() {
        return Err(ServerError::Unauthorized("empty bearer token".to_owned()));
    }

    let token = secret_string(raw_token);
    let profile = authenticate_secret_hash_only(store, &token).await?;
    Ok(AuthUser { profile })
}

/// Verify a raw bearer token (SHA-256 hash revocation state in [`crate::store::MetadataStore`]
/// followed by FIPS 204 `ML-DSA-65` signature verification when prefixed with [`PQC_TOKEN_PREFIX`]).
///
/// Shared between REST [`AuthUser`] extraction and the in-band WebSocket auth handshake so both
/// transports enforce identical cryptographic and revocation invariants. Checking the O(1) token
/// hash table and active-user status before cryptographic verification ensures forged or unknown
/// `unbak_pqt_` headers cannot trigger unauthenticated signature verification.
///
/// # Errors
/// Returns [`ServerError::Unauthorized`] if the token is empty, has been revoked/expired, belongs
/// to a deactivated user, fails signature verification, or has a mismatched subject user ID.
pub async fn authenticate_bearer_token(
    store: &dyn crate::store::MetadataStore,
    raw_token: &str,
) -> Result<AuthUser> {
    if raw_token.is_empty() {
        return Err(ServerError::Unauthorized("empty bearer token".to_owned()));
    }

    let token = secret_string(raw_token);
    let profile = authenticate_secret_hash_only(store, &token).await?;
    if raw_token.starts_with(PQC_TOKEN_PREFIX) {
        let verified_uid = store.verify_pqc_token(&token).await?;
        if verified_uid != profile.id {
            return Err(ServerError::Unauthorized(
                "invalid or expired bearer token".to_owned(),
            ));
        }
    }
    Ok(AuthUser { profile })
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ServerError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self> {
        let header = parts
            .headers
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                ServerError::Unauthorized("missing Authorization Bearer header".to_owned())
            })?;

        let raw_token = header.strip_prefix("Bearer ").ok_or_else(|| {
            ServerError::Unauthorized("Authorization header must use Bearer scheme".to_owned())
        })?;

        authenticate_bearer_token(state.store.as_ref(), raw_token).await
    }
}

/// Enforce four-eyes approval (`author_id != approver_id`) on policy versions.
///
/// # Errors
/// Returns [`ServerError::FourEyesViolation`] if `author_id == approver_id`.
pub fn enforce_four_eyes(author_id: Uuid, approver_id: Uuid) -> Result<()> {
    if author_id == approver_id {
        Err(ServerError::FourEyesViolation)
    } else {
        Ok(())
    }
}

/// Hash a password with Argon2id using CSPRNG salt (synchronous CPU-bound helper).
///
/// Prefer [`hash_password_async`] inside async handlers to avoid blocking Tokio worker threads.
///
/// # Errors
/// Returns [`ServerError::Crypto`] if password hashing fails.
pub fn hash_password(password: &ZeroizingSecret) -> Result<String> {
    let params = Params::new(19_456, 2, 1, None)
        .map_err(|e| ServerError::Crypto(format!("invalid argon2 parameters: {e}")))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let hash = argon2
        .hash_password(password.expose_secret().as_bytes())
        .map_err(|e| ServerError::Crypto(format!("argon2 hash failed: {e}")))?;
    Ok(hash.to_string())
}

/// Default upper bound on simultaneous Argon2id hashing and verification tasks.
///
/// Each Argon2id operation allocates 19,456 KiB (~19 MiB), so capping concurrency at 4 keeps
/// peak Argon2id memory well below 100 MiB even under sustained login bursts.
pub const DEFAULT_ARGON2_MAX_CONCURRENCY: usize = 4;

/// Maximum number of concurrent Argon2id operations allowed per limiter instance.
///
/// Bounded by `min(available_parallelism, DEFAULT_ARGON2_MAX_CONCURRENCY)` and always at least 1.
pub fn argon2_max_concurrency() -> usize {
    std::thread::available_parallelism()
        .map(NonZeroUsize::get)
        .unwrap_or(DEFAULT_ARGON2_MAX_CONCURRENCY)
        .clamp(1, DEFAULT_ARGON2_MAX_CONCURRENCY)
}

/// Default concurrency cap for unauthenticated `POST /api/auth/login` requests.
///
/// Reserves 1 permit of Argon2id headroom for authenticated admin password hashing
/// (`POST /api/users`, `POST /api/users/{id}/reset-password`) whenever [`argon2_max_concurrency`]
/// is greater than 1, preventing unauthenticated login bursts from starving admin mutations.
pub fn default_login_concurrency_limit() -> usize {
    argon2_max_concurrency().saturating_sub(1).max(1)
}

/// Per-instance concurrency limiter for Argon2id password hashing and verification.
///
/// Cloning an [`Argon2Limiter`] shares the underlying semaphore so an [`crate::InMemoryStore`]
/// and [`crate::AppState`] within the same server instance share one memory budget, while
/// separate server instances (and parallel tests) remain completely isolated.
#[derive(Clone, Debug)]
pub struct Argon2Limiter {
    semaphore: Arc<Semaphore>,
    max_concurrency: usize,
}

impl Default for Argon2Limiter {
    fn default() -> Self {
        Self::new(argon2_max_concurrency())
    }
}

impl Argon2Limiter {
    /// Create a new limiter allowing at most `max_concurrency` (clamped to `>= 1`) simultaneous
    /// Argon2id operations.
    pub fn new(max_concurrency: usize) -> Self {
        let cap = max_concurrency.max(1);
        Self {
            semaphore: Arc::new(Semaphore::new(cap)),
            max_concurrency: cap,
        }
    }

    /// Maximum number of simultaneous Argon2id operations permitted by this limiter.
    pub fn max_concurrency(&self) -> usize {
        self.max_concurrency
    }

    /// Offload Argon2id password hashing onto Tokio's blocking thread pool, waiting asynchronously
    /// for a permit rather than failing fast with HTTP 429.
    ///
    /// Intended for authenticated administrative mutations (`POST /api/users`,
    /// `POST /api/users/{id}/reset-password`) and bootstrap/test setup so simultaneous Argon2id
    /// memory stays strictly bounded without starving admin operations.
    ///
    /// # Errors
    /// Returns [`ServerError::Crypto`] if hashing fails, or [`ServerError::Internal`] if the
    /// semaphore is closed or the blocking task fails to join.
    pub async fn hash_password_async(&self, password: ZeroizingSecret) -> Result<String> {
        run_argon2_blocking_wait(Arc::clone(&self.semaphore), "hash", move || {
            hash_password(&password)
        })
        .await
    }

    /// Offload Argon2id password verification onto Tokio's blocking thread pool using fail-fast
    /// permit acquisition (`try_acquire_owned`).
    ///
    /// Intended for unauthenticated login paths so excess concurrent verification bursts are shed
    /// immediately with [`ServerError::TooManyRequests`] (HTTP 429) before allocating 19 MiB
    /// Argon2id buffers.
    ///
    /// # Errors
    /// Returns [`ServerError::TooManyRequests`] if this limiter is saturated, or
    /// [`ServerError::Unauthorized`] with a uniform `"invalid credentials"` message if
    /// verification fails.
    pub async fn try_verify_password_async(
        &self,
        password: ZeroizingSecret,
        stored_phc_hash: ZeroizingSecret,
    ) -> Result<()> {
        run_argon2_blocking_try(Arc::clone(&self.semaphore), "verify", move || {
            verify_password(&password, stored_phc_hash.expose_secret())
        })
        .await
    }
}

fn default_waiting_argon2_semaphore() -> &'static Arc<Semaphore> {
    static SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();
    SEMAPHORE.get_or_init(|| Arc::new(Semaphore::new(argon2_max_concurrency())))
}

async fn run_argon2_blocking_try<F, T>(
    semaphore: Arc<Semaphore>,
    operation: &'static str,
    f: F,
) -> Result<T>
where
    F: FnOnce() -> Result<T> + Send + 'static,
    T: Send + 'static,
{
    let permit = semaphore.try_acquire_owned().map_err(|_| {
        ServerError::TooManyRequests(format!(
            "password {operation} capacity exceeded; retry shortly"
        ))
    })?;
    tokio::task::spawn_blocking(move || {
        // Hold the owned permit inside the blocking task so cancelled client futures cannot
        // release capacity before Argon2id finishes and frees its 19 MiB memory buffer.
        let _permit = permit;
        f()
    })
    .await
    .map_err(|e| ServerError::Internal(format!("password {operation} task failed: {e}")))?
}

async fn run_argon2_blocking_wait<F, T>(
    semaphore: Arc<Semaphore>,
    operation: &'static str,
    f: F,
) -> Result<T>
where
    F: FnOnce() -> Result<T> + Send + 'static,
    T: Send + 'static,
{
    let permit = semaphore
        .acquire_owned()
        .await
        .map_err(|_| ServerError::Internal(format!("password {operation} semaphore closed")))?;
    tokio::task::spawn_blocking(move || {
        // Hold the owned permit inside the blocking task so cancelled client futures cannot
        // release capacity before Argon2id finishes and frees its 19 MiB memory buffer.
        let _permit = permit;
        f()
    })
    .await
    .map_err(|e| ServerError::Internal(format!("password {operation} task failed: {e}")))?
}

/// Offload Argon2id password hashing onto Tokio's blocking thread pool under a bounded waiting
/// concurrency semaphore (`acquire_owned().await`).
///
/// Simultaneous Argon2id memory stays strictly bounded without returning
/// [`ServerError::TooManyRequests`] to authenticated callers or parallel test suites.
///
/// # Errors
/// Returns [`ServerError::Crypto`] if hashing fails, or [`ServerError::Internal`] if the blocking
/// task fails to join.
pub async fn hash_password_async(password: ZeroizingSecret) -> Result<String> {
    run_argon2_blocking_wait(
        Arc::clone(default_waiting_argon2_semaphore()),
        "hash",
        move || hash_password(&password),
    )
    .await
}

/// Verify a plaintext password against a stored PHC-format Argon2id hash (synchronous helper).
///
/// Prefer [`verify_password_async`] or [`Argon2Limiter::try_verify_password_async`] inside async
/// handlers to avoid blocking Tokio worker threads.
///
/// # Errors
/// Returns [`ServerError::Unauthorized`] with a uniform `"invalid credentials"` message on failure.
pub fn verify_password(password: &ZeroizingSecret, stored_phc_hash: &str) -> Result<()> {
    let parsed = PasswordHash::new(stored_phc_hash)
        .map_err(|_| ServerError::Unauthorized("invalid credentials".to_owned()))?;
    Argon2::default()
        .verify_password(password.expose_secret().as_bytes(), &parsed)
        .map_err(|_| ServerError::Unauthorized("invalid credentials".to_owned()))
}

/// Offload Argon2id password verification onto Tokio's blocking thread pool under a bounded
/// waiting concurrency semaphore (`acquire_owned().await`).
///
/// For unauthenticated login paths that should shed excess load with HTTP 429, use a per-instance
/// [`Argon2Limiter::try_verify_password_async`].
///
/// # Errors
/// Returns [`ServerError::Unauthorized`] with a uniform `"invalid credentials"` message if
/// verification fails, or [`ServerError::Internal`] if the blocking task fails to join.
pub async fn verify_password_async(
    password: ZeroizingSecret,
    stored_phc_hash: ZeroizingSecret,
) -> Result<()> {
    run_argon2_blocking_wait(
        Arc::clone(default_waiting_argon2_semaphore()),
        "verify",
        move || verify_password(&password, stored_phc_hash.expose_secret()),
    )
    .await
}

static DUMMY_PASSWORD_HASH: OnceLock<String> = OnceLock::new();
static DUMMY_PASSWORD_HASH_SYNC_LOCK: Mutex<()> = Mutex::new(());
static DUMMY_PASSWORD_HASH_ASYNC_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

/// Return a cached valid Argon2id PHC hash used for dummy verification when a username is missing
/// or inactive, equalizing login timing against account-enumeration attacks.
///
/// Initialization is serialized so concurrent first callers cannot run duplicate Argon2id hashes.
///
/// # Errors
/// Returns [`ServerError::Crypto`] if password hashing fails or [`ServerError::Internal`] if the
/// initialization lock is poisoned.
pub fn dummy_password_hash() -> Result<ZeroizingSecret> {
    if let Some(existing) = DUMMY_PASSWORD_HASH.get() {
        return Ok(secret_string(existing.as_str()));
    }
    let _guard = DUMMY_PASSWORD_HASH_SYNC_LOCK
        .lock()
        .map_err(|_| ServerError::Internal("dummy password hash lock poisoned".to_owned()))?;
    if let Some(existing) = DUMMY_PASSWORD_HASH.get() {
        return Ok(secret_string(existing.as_str()));
    }
    let dummy_secret = secret_string("unbak-dummy-timing-equalization-sentinel");
    let computed = hash_password(&dummy_secret)?;
    let stored = DUMMY_PASSWORD_HASH.get_or_init(|| computed);
    Ok(secret_string(stored.as_str()))
}

/// Async counterpart to [`dummy_password_hash`] that computes the cached dummy Argon2id PHC hash
/// once via [`hash_password_async`] under the bounded waiting concurrency semaphore.
///
/// # Errors
/// Returns [`ServerError::Crypto`] or [`ServerError::Internal`] on hashing failure.
pub async fn dummy_password_hash_async() -> Result<ZeroizingSecret> {
    if let Some(existing) = DUMMY_PASSWORD_HASH.get() {
        return Ok(secret_string(existing.as_str()));
    }
    let lock = DUMMY_PASSWORD_HASH_ASYNC_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = lock.lock().await;
    if let Some(existing) = DUMMY_PASSWORD_HASH.get() {
        return Ok(secret_string(existing.as_str()));
    }
    let dummy_secret = secret_string("unbak-dummy-timing-equalization-sentinel");
    let computed = hash_password_async(dummy_secret).await?;
    let stored = DUMMY_PASSWORD_HASH.get_or_init(|| computed);
    Ok(secret_string(stored.as_str()))
}

/// Generate a cryptographically random opaque bearer token (`unbak_tok_<64 hex chars>`) wrapped in
/// [`ZeroizingSecret`].
///
/// # Errors
/// Returns [`ServerError::Crypto`] if OS CSPRNG fails.
pub fn generate_bearer_token() -> Result<ZeroizingSecret> {
    let mut raw = Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut *raw)
        .map_err(|e| ServerError::Crypto(format!("OS CSPRNG failed while minting token: {e}")))?;
    let encoded = format!("{TOKEN_PREFIX}{}", hex::encode(*raw));
    Ok(secret_string(encoded))
}

#[derive(Debug, Serialize, Deserialize)]
struct PqcTokenClaims {
    v: u8,
    uid: Uuid,
    exp: i64,
    kid: String,
    alg: String,
    nonce: String,
}

/// Mint a NIST FIPS 204 `ML-DSA-65` signed bearer token (`unbak_pqt_<payload>.<sig>`).
///
/// The token carries a 256-bit CSPRNG nonce so every session produces a unique SHA-256 digest in
/// `api_tokens`, enabling both stateless post-quantum signature verification and immediate server
/// revocation.
///
/// # Errors
/// Returns [`ServerError::Crypto`] if OS CSPRNG or `ML-DSA-65` signing fails.
pub fn mint_pqc_bearer_token(
    signing_key: &MlDsa65Keypair,
    user_id: Uuid,
    expires_at: Timestamp,
) -> Result<(ZeroizingSecret, String)> {
    let mut nonce = Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut *nonce).map_err(|e| {
        ServerError::Crypto(format!("OS CSPRNG failed while minting PQC token: {e}"))
    })?;

    let claims = PqcTokenClaims {
        v: 1,
        uid: user_id,
        exp: expires_at.as_second(),
        kid: signing_key.key_id().to_owned(),
        alg: PQC_SIG_ALGORITHM.to_owned(),
        nonce: hex::encode(*nonce),
    };
    let payload_json = serde_json::to_vec(&claims)
        .map_err(|e| ServerError::Internal(format!("serialize PQC token claims: {e}")))?;
    let payload_b64 = URL_SAFE_NO_PAD.encode(&payload_json);

    let sig_std_b64 = signing_key
        .sign_with_context(PQC_TOKEN_SIG_CONTEXT, payload_b64.as_bytes())
        .map_err(|e| ServerError::Crypto(format!("ML-DSA-65 token sign failed: {e}")))?;
    let sig_bytes = STANDARD
        .decode(&sig_std_b64)
        .map_err(|e| ServerError::Crypto(format!("decode signature bytes: {e}")))?;
    let sig_b64url = URL_SAFE_NO_PAD.encode(&sig_bytes);

    let encoded = format!("{PQC_TOKEN_PREFIX}{payload_b64}.{sig_b64url}");
    Ok((secret_string(encoded), sig_std_b64))
}

/// Verify the `ML-DSA-65` signature and expiration of a `unbak_pqt_...` bearer token against the
/// set of active and retired token-signing verifying keys.
///
/// # Errors
/// Returns [`ServerError::Unauthorized`] if the token format, signature, key ID, or expiry is invalid.
pub fn verify_pqc_bearer_token(
    token: &ZeroizingSecret,
    verifying_keys: &[PqcKeySummary],
) -> Result<Uuid> {
    let raw = token.expose_secret().as_str();
    let body = raw
        .strip_prefix(PQC_TOKEN_PREFIX)
        .ok_or_else(|| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;
    let (payload_b64, sig_b64url) = body
        .split_once('.')
        .ok_or_else(|| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;

    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .map_err(|_| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;
    let claims: PqcTokenClaims = serde_json::from_slice(&payload_bytes)
        .map_err(|_| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;

    if claims.v != 1 || claims.alg != PQC_SIG_ALGORITHM {
        return Err(ServerError::Unauthorized(
            "invalid or expired bearer token".to_owned(),
        ));
    }
    if claims.exp <= Timestamp::now().as_second() {
        return Err(ServerError::Unauthorized(
            "invalid or expired bearer token".to_owned(),
        ));
    }

    let key = verifying_keys
        .iter()
        .find(|k| k.key_id == claims.kid)
        .ok_or_else(|| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;

    let sig_bytes = URL_SAFE_NO_PAD
        .decode(sig_b64url)
        .map_err(|_| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;
    let sig_std_b64 = STANDARD.encode(&sig_bytes);

    verify_ml_dsa_65_b64(
        &key.public_key_b64,
        PQC_TOKEN_SIG_CONTEXT,
        payload_b64.as_bytes(),
        &sig_std_b64,
    )
    .map_err(|_| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;

    Ok(claims.uid)
}

/// Hash a bearer token with SHA-256 so only token digests are persisted or compared in the store.
pub fn hash_bearer_token(token: &ZeroizingSecret) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"unbak:token:v1\0");
    hasher.update(token.expose_secret().as_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// Constant-time comparison of two 32-byte token digests.
pub fn token_hashes_equal(a: &[u8; 32], b: &[u8; 32]) -> bool {
    bool::from(a.ct_eq(b))
}

#[cfg(test)]
mod tests {
    use jiff::SignedDuration;

    use super::*;
    use crate::models::PqcKeyPurpose;

    #[tokio::test]
    async fn argon2_hash_and_verify_async_round_trip() {
        let pw = secret_string("synthetic-test-passphrase-99");
        let hash = hash_password_async(pw).await.expect("hash password");
        assert!(hash.starts_with("$argon2id$"));

        verify_password_async(
            secret_string("synthetic-test-passphrase-99"),
            secret_string(hash.clone()),
        )
        .await
        .expect("verify correct password");

        let err = verify_password_async(secret_string("wrong-passphrase"), secret_string(hash))
            .await
            .expect_err("wrong password must fail");
        assert!(matches!(err, ServerError::Unauthorized(ref m) if m == "invalid credentials"));
    }

    #[test]
    fn bearer_token_generation_pqc_signing_and_hashing() {
        let t1 = generate_bearer_token().expect("token 1");
        let t2 = generate_bearer_token().expect("token 2");
        assert!(t1.expose_secret().starts_with(TOKEN_PREFIX));
        assert_eq!(format!("{t1}"), "<redacted>");

        let h1 = hash_bearer_token(&t1);
        let h2 = hash_bearer_token(&t2);
        assert!(token_hashes_equal(&h1, &h1));
        assert!(!token_hashes_equal(&h1, &h2));

        let kp = MlDsa65Keypair::generate("pqc-tok-test-1").expect("ml-dsa key");
        let summary = PqcKeySummary {
            key_id: kp.key_id().to_owned(),
            purpose: PqcKeyPurpose::TokenSigning,
            algorithm: PQC_SIG_ALGORITHM.to_owned(),
            standard: "NIST FIPS 204".to_owned(),
            public_key_b64: kp.verifying_key_b64(),
            fingerprint_sha256: kp.fingerprint_sha256().to_owned(),
            active: true,
            created_at: Timestamp::now(),
            rotated_at: None,
        };
        let uid = Uuid::new_v4();
        let exp = Timestamp::now() + SignedDuration::from_hours(1);
        let (pqc_tok, sig) = mint_pqc_bearer_token(&kp, uid, exp).expect("mint pqc token");
        assert!(pqc_tok.expose_secret().starts_with(PQC_TOKEN_PREFIX));
        assert!(!sig.is_empty());

        let verified_uid =
            verify_pqc_bearer_token(&pqc_tok, std::slice::from_ref(&summary)).expect("verify");
        assert_eq!(verified_uid, uid);

        // Tampering with the token payload or signature fails verification.
        let mut tampered = pqc_tok.expose_secret().as_str().to_owned();
        let last = tampered.pop().expect("non-empty");
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        assert!(
            verify_pqc_bearer_token(&secret_string(tampered), std::slice::from_ref(&summary))
                .is_err()
        );

        // Expired token is rejected.
        let expired_at = Timestamp::now() - SignedDuration::from_secs(10);
        let (exp_tok, _) = mint_pqc_bearer_token(&kp, uid, expired_at).expect("mint expired");
        assert!(verify_pqc_bearer_token(&exp_tok, &[summary]).is_err());
    }

    #[test]
    fn effective_permission_resolution_enforces_deny_over_grant() {
        let effective = resolve_effective_permissions(
            [Permission::CatalogRead, Permission::PoliciesAuthor],
            &[
                PermissionOverride {
                    permission: Permission::AuditRead,
                    effect: PermissionEffect::Grant,
                    reason: "temp audit access".to_owned(),
                },
                PermissionOverride {
                    permission: Permission::PoliciesAuthor,
                    effect: PermissionEffect::Deny,
                    reason: "frozen during review".to_owned(),
                },
            ],
        );
        assert!(effective.contains(&Permission::CatalogRead));
        assert!(effective.contains(&Permission::AuditRead));
        assert!(!effective.contains(&Permission::PoliciesAuthor));
    }

    #[test]
    fn four_eyes_rejects_self_approval_and_allows_distinct_approver() {
        let alice = Uuid::new_v4();
        let bob = Uuid::new_v4();
        assert!(matches!(
            enforce_four_eyes(alice, alice),
            Err(ServerError::FourEyesViolation)
        ));
        enforce_four_eyes(alice, bob).expect("distinct approver allowed");
    }

    #[test]
    fn primary_role_fallback_permissions_malformed_hash_and_dummy_hash_cache() {
        let user = AuthUser {
            profile: UserProfile {
                id: Uuid::new_v4(),
                username: "empty_roles".to_owned(),
                display_name: "Empty".to_owned(),
                roles: vec![],
                permissions: vec![Permission::CatalogRead],
                permission_overrides: vec![],
                active: true,
                active_sessions: 0,
                created_at: Timestamp::now(),
            },
        };
        assert_eq!(user.primary_role_label(), "viewer");
        assert!(user.require_permission(Permission::CatalogRead).is_ok());
        assert!(matches!(
            user.require_permission(Permission::UsersManage),
            Err(ServerError::Forbidden(_))
        ));
        assert!(
            user.require_any_permission(&[Permission::UsersManage, Permission::CatalogRead])
                .is_ok()
        );
        assert!(matches!(
            user.require_any_permission(&[Permission::UsersManage, Permission::RolesManage]),
            Err(ServerError::Forbidden(_))
        ));

        let err = verify_password(&secret_string("pw"), "not-a-valid-phc-hash")
            .expect_err("malformed PHC hash must fail");
        assert!(matches!(err, ServerError::Unauthorized(_)));

        let d1 = dummy_password_hash().expect("dummy 1");
        let d2 = dummy_password_hash().expect("dummy 2 cached");
        assert_eq!(d1.expose_secret().as_str(), d2.expose_secret().as_str());
    }

    #[tokio::test]
    async fn argon2_semaphore_sheds_when_saturated_and_releases_on_completion() {
        let sem = Arc::new(Semaphore::new(1));
        let held = Arc::clone(&sem)
            .try_acquire_owned()
            .expect("acquire sole permit");

        let err = run_argon2_blocking_try(Arc::clone(&sem), "verify", || Ok(()))
            .await
            .expect_err("saturated semaphore must return TooManyRequests");
        assert!(matches!(err, ServerError::TooManyRequests(_)));

        drop(held);
        run_argon2_blocking_try(Arc::clone(&sem), "verify", || Ok(()))
            .await
            .expect("permit released after completion");
        assert_eq!(sem.available_permits(), 1);
    }

    #[tokio::test]
    async fn argon2_limiter_hash_waits_instead_of_returning_429() {
        let limiter = Argon2Limiter::new(1);
        let held = Arc::clone(&limiter.semaphore)
            .try_acquire_owned()
            .expect("acquire sole permit");

        let limiter_for_task = limiter.clone();
        let hash_task = tokio::spawn(async move {
            limiter_for_task
                .hash_password_async(secret_string("synthetic-admin-pass-123!"))
                .await
        });

        // Give the spawned task a chance to queue on the semaphore while the permit is held.
        tokio::task::yield_now().await;
        assert!(!hash_task.is_finished());

        drop(held);
        let hash = hash_task
            .await
            .expect("join hash task")
            .expect("waiting hash must succeed without TooManyRequests");
        assert!(hash.starts_with("$argon2id$"));
        assert_eq!(limiter.semaphore.available_permits(), 1);
    }

    #[tokio::test]
    async fn parallel_hash_password_async_above_cap_never_fails_with_429() {
        let count = DEFAULT_ARGON2_MAX_CONCURRENCY + 4;
        let mut handles = Vec::with_capacity(count);
        for i in 0..count {
            handles.push(tokio::spawn(async move {
                hash_password_async(secret_string(format!("synthetic-parallel-pass-{i}!")))
                    .await
                    .expect("parallel hash_password_async must wait instead of failing with 429")
            }));
        }
        for handle in handles {
            let hash = handle.await.expect("join hash task");
            assert!(hash.starts_with("$argon2id$"));
        }
    }

    #[tokio::test]
    async fn dummy_password_hash_async_caches_value() {
        let d1 = dummy_password_hash_async().await.expect("dummy async 1");
        let d2 = dummy_password_hash_async().await.expect("dummy async 2");
        assert_eq!(d1.expose_secret().as_str(), d2.expose_secret().as_str());
        assert!(d1.expose_secret().starts_with("$argon2id$"));
    }

    struct CountingPqcStore {
        inner: Arc<crate::InMemoryStore>,
        verify_pqc_calls: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[async_trait::async_trait]
    impl crate::store::MetadataStore for CountingPqcStore {
        async fn create_user(&self, _user: crate::NewUser) -> Result<UserProfile> {
            unimplemented!()
        }
        async fn authenticate_password(
            &self,
            _username: &str,
            _password: ZeroizingSecret,
        ) -> Result<UserProfile> {
            unimplemented!()
        }
        async fn store_token(
            &self,
            _user_id: Uuid,
            _name: &str,
            _token_hash: [u8; 32],
            _expires_at: Timestamp,
        ) -> Result<()> {
            unimplemented!()
        }
        async fn authenticate_token(&self, token_hash: &[u8; 32]) -> Result<UserProfile> {
            self.inner.authenticate_token(token_hash).await
        }
        async fn list_connections(&self) -> Result<Vec<crate::models::Connection>> {
            unimplemented!()
        }
        async fn create_connection(
            &self,
            _actor: &AuthUser,
            _req: crate::models::CreateConnectionRequest,
        ) -> Result<crate::models::Connection> {
            unimplemented!()
        }
        async fn list_sinks(&self) -> Result<Vec<crate::models::SinkRecord>> {
            unimplemented!()
        }
        async fn create_sink(
            &self,
            _actor: &AuthUser,
            _req: crate::models::CreateSinkRequest,
        ) -> Result<crate::models::SinkRecord> {
            unimplemented!()
        }
        async fn list_secrets(&self) -> Result<Vec<crate::models::SecretRef>> {
            unimplemented!()
        }
        async fn create_secret(
            &self,
            _actor: &AuthUser,
            _req: crate::models::CreateSecretRequest,
        ) -> Result<crate::models::SecretRef> {
            unimplemented!()
        }
        async fn rotate_secret(
            &self,
            _actor: &AuthUser,
            _secret_id: Uuid,
            _req: crate::models::RotateSecretRequest,
        ) -> Result<crate::models::SecretRef> {
            unimplemented!()
        }
        async fn register_snapshot(
            &self,
            _connection_id: Uuid,
            _snapshot_key: String,
            _database_name: Option<String>,
            _backup_lsn: Option<String>,
            _tables: Vec<crate::models::CatalogTableDto>,
        ) -> Result<crate::models::SourceSnapshot> {
            unimplemented!()
        }
        async fn list_snapshots(
            &self,
            _connection_id: Uuid,
        ) -> Result<Vec<crate::models::SourceSnapshot>> {
            unimplemented!()
        }
        async fn get_catalog(&self, _snapshot_id: Uuid) -> Result<crate::models::CatalogResponse> {
            unimplemented!()
        }
        async fn upsert_doc(
            &self,
            _actor: &AuthUser,
            _req: crate::models::UpsertDocRequest,
        ) -> Result<crate::models::DocEntry> {
            unimplemented!()
        }
        async fn register_classification_suggestion(
            &self,
            _suggestion: crate::NewClassificationSuggestion,
        ) -> Result<crate::models::ClassificationSuggestion> {
            unimplemented!()
        }
        async fn list_classifications(
            &self,
            _snapshot_id: Uuid,
            _include_masked_samples: bool,
        ) -> Result<Vec<crate::models::ClassificationSuggestion>> {
            unimplemented!()
        }
        async fn review_classification(
            &self,
            _actor: &AuthUser,
            _suggestion_id: Uuid,
            _req: crate::models::ReviewClassificationRequest,
        ) -> Result<crate::models::ClassificationRecord> {
            unimplemented!()
        }
        async fn unmask_sample(
            &self,
            _actor: &AuthUser,
            _suggestion_id: Uuid,
            _req: crate::models::UnmaskSampleRequest,
        ) -> Result<crate::models::UnmaskSampleResponse> {
            unimplemented!()
        }
        async fn list_policies(&self) -> Result<Vec<crate::models::Policy>> {
            unimplemented!()
        }
        async fn create_policy(
            &self,
            _actor: &AuthUser,
            _req: crate::models::CreatePolicyRequest,
        ) -> Result<crate::models::Policy> {
            unimplemented!()
        }
        async fn create_policy_version(
            &self,
            _actor: &AuthUser,
            _policy_id: Uuid,
            _req: crate::models::CreatePolicyVersionRequest,
        ) -> Result<crate::models::PolicyVersion> {
            unimplemented!()
        }
        async fn submit_policy_version(
            &self,
            _actor: &AuthUser,
            _policy_id: Uuid,
            _version: u32,
        ) -> Result<crate::models::PolicyVersion> {
            unimplemented!()
        }
        async fn approve_policy_version(
            &self,
            _actor: &AuthUser,
            _policy_id: Uuid,
            _version: u32,
            _req: crate::models::ApprovalDecisionRequest,
        ) -> Result<crate::models::PolicyDecisionResponse> {
            unimplemented!()
        }
        async fn reject_policy_version(
            &self,
            _actor: &AuthUser,
            _policy_id: Uuid,
            _version: u32,
            _req: crate::models::ApprovalDecisionRequest,
        ) -> Result<crate::models::PolicyDecisionResponse> {
            unimplemented!()
        }
        async fn export_policy(
            &self,
            _policy_id: Uuid,
            _version: Option<u32>,
        ) -> Result<crate::models::PolicyExport> {
            unimplemented!()
        }
        async fn list_pipelines(&self) -> Result<Vec<crate::models::Pipeline>> {
            unimplemented!()
        }
        async fn create_pipeline(
            &self,
            _actor: &AuthUser,
            _req: crate::models::CreatePipelineRequest,
        ) -> Result<crate::models::Pipeline> {
            unimplemented!()
        }
        async fn dry_run_pipeline(
            &self,
            _pipeline_id: Uuid,
        ) -> Result<crate::models::DryRunResponse> {
            unimplemented!()
        }
        async fn start_run(
            &self,
            _actor: &AuthUser,
            _pipeline_id: Uuid,
            _req: crate::models::StartRunRequest,
        ) -> Result<crate::models::Run> {
            unimplemented!()
        }
        async fn get_run(&self, _run_id: Uuid) -> Result<crate::models::Run> {
            unimplemented!()
        }
        async fn commit_run(
            &self,
            _actor: &AuthUser,
            _run_id: Uuid,
            _req: crate::models::CommitRunRequest,
        ) -> Result<crate::models::Run> {
            unimplemented!()
        }
        async fn abort_run(
            &self,
            _actor: &AuthUser,
            _run_id: Uuid,
            _req: crate::models::AbortRunRequest,
        ) -> Result<crate::models::Run> {
            unimplemented!()
        }
        async fn get_compliance_report(
            &self,
            _run_id: Uuid,
        ) -> Result<crate::models::ComplianceReport> {
            unimplemented!()
        }
        async fn get_lineage(&self, _run_id: Uuid) -> Result<Vec<crate::models::LineageEdge>> {
            unimplemented!()
        }
        async fn lease_next_partition(
            &self,
            _req: crate::models::LeasePartitionRequest,
            _now: Timestamp,
        ) -> Result<Option<crate::models::RunPartition>> {
            unimplemented!()
        }
        async fn heartbeat_partition(
            &self,
            _partition_row_id: Uuid,
            _req: crate::models::HeartbeatRequest,
            _now: Timestamp,
        ) -> Result<crate::models::RunPartition> {
            unimplemented!()
        }
        async fn complete_partition(
            &self,
            _partition_row_id: Uuid,
            _req: crate::models::CompletePartitionRequest,
        ) -> Result<crate::models::RunPartition> {
            unimplemented!()
        }
        async fn fail_partition(
            &self,
            _partition_row_id: Uuid,
            _req: crate::models::FailPartitionRequest,
        ) -> Result<crate::models::RunPartition> {
            unimplemented!()
        }
        async fn append_audit(
            &self,
            _event: crate::AuditEvent,
        ) -> Result<crate::models::AuditEntry> {
            unimplemented!()
        }
        async fn list_audit(&self) -> Result<crate::models::AuditListResponse> {
            unimplemented!()
        }
        async fn verify_audit_log(&self) -> Result<crate::models::AuditVerifyResponse> {
            unimplemented!()
        }
        async fn render_duckdb_views(&self, _sink_ref: &str) -> Result<String> {
            unimplemented!()
        }
        async fn pqc_public_keys(&self) -> Result<crate::models::PqcPublicKeysResponse> {
            unimplemented!()
        }
        async fn decrypt_pqc_credential(
            &self,
            _aad: &str,
            _envelope: &crate::models::PqcEncryptedEnvelope,
        ) -> Result<ZeroizingSecret> {
            unimplemented!()
        }
        async fn mint_pqc_session_token(
            &self,
            _user_id: Uuid,
            _name: &str,
            _expires_at: Timestamp,
        ) -> Result<ZeroizingSecret> {
            unimplemented!()
        }
        async fn verify_pqc_token(&self, token: &ZeroizingSecret) -> Result<Uuid> {
            self.verify_pqc_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.verify_pqc_token(token).await
        }
        async fn rotate_pqc_keys(
            &self,
            _actor: &AuthUser,
            _req: crate::models::RotatePqcKeysRequest,
        ) -> Result<crate::models::PqcPublicKeysResponse> {
            unimplemented!()
        }
        async fn list_users(&self) -> Result<Vec<UserProfile>> {
            unimplemented!()
        }
        async fn get_user(&self, _user_id: Uuid) -> Result<UserProfile> {
            unimplemented!()
        }
        async fn create_user_admin(
            &self,
            _actor: &AuthUser,
            _username: String,
            _display_name: String,
            _password_hash: String,
            _roles: Vec<String>,
            _permission_overrides: Vec<PermissionOverride>,
            _pqc_transport: &str,
        ) -> Result<UserProfile> {
            unimplemented!()
        }
        async fn update_user(
            &self,
            _actor: &AuthUser,
            _user_id: Uuid,
            _req: crate::models::UpdateUserRequest,
        ) -> Result<UserProfile> {
            unimplemented!()
        }
        async fn reset_user_password(
            &self,
            _actor: &AuthUser,
            _user_id: Uuid,
            _password_hash: String,
            _pqc_transport: &str,
        ) -> Result<crate::models::RevokeSessionsResponse> {
            unimplemented!()
        }
        async fn revoke_user_sessions(
            &self,
            _actor: &AuthUser,
            _user_id: Uuid,
        ) -> Result<crate::models::RevokeSessionsResponse> {
            unimplemented!()
        }
        async fn delete_user(
            &self,
            _actor: &AuthUser,
            _user_id: Uuid,
        ) -> Result<crate::models::DeleteUserResponse> {
            unimplemented!()
        }
        async fn list_roles(&self) -> Result<Vec<crate::models::RoleRecord>> {
            unimplemented!()
        }
        async fn create_role(
            &self,
            _actor: &AuthUser,
            _req: crate::models::CreateRoleRequest,
        ) -> Result<crate::models::RoleRecord> {
            unimplemented!()
        }
        async fn update_role(
            &self,
            _actor: &AuthUser,
            _role_id: Uuid,
            _req: crate::models::UpdateRoleRequest,
        ) -> Result<crate::models::RoleRecord> {
            unimplemented!()
        }
        async fn delete_role(
            &self,
            _actor: &AuthUser,
            _role_id: Uuid,
        ) -> Result<crate::models::DeleteRoleResponse> {
            unimplemented!()
        }
    }

    #[tokio::test]
    async fn authenticate_bearer_token_checks_hash_before_pqc_and_enforces_uid_match() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use crate::models::UpdateUserRequest;
        use crate::store::MetadataStore;
        use crate::{InMemoryStore, NewUser};

        let inner = Arc::new(InMemoryStore::new());
        let verify_calls = Arc::new(AtomicUsize::new(0));
        let store = CountingPqcStore {
            inner: Arc::clone(&inner),
            verify_pqc_calls: Arc::clone(&verify_calls),
        };

        let pw_hash = hash_password_async(secret_string("synthetic-auth-pass-1"))
            .await
            .expect("hash");
        let admin = inner
            .create_user(NewUser {
                username: "auth.admin".to_owned(),
                display_name: "Auth Admin".to_owned(),
                password_hash: pw_hash.clone(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let viewer = inner
            .create_user(NewUser {
                username: "auth.viewer".to_owned(),
                display_name: "Auth Viewer".to_owned(),
                password_hash: pw_hash,
                roles: vec![Role::Viewer],
            })
            .await
            .expect("create viewer");
        let admin_actor = AuthUser {
            profile: admin.clone(),
        };

        // 1. Unknown forged unbak_pqt_ token fails at hash lookup without invoking verify_pqc_token.
        let keys = inner.pqc_public_keys().await.expect("pqc keys");
        let forged_claims = PqcTokenClaims {
            v: 1,
            uid: Uuid::nil(),
            exp: (Timestamp::now() + SignedDuration::from_hours(1)).as_second(),
            kid: keys.token_signing.key_id,
            alg: PQC_SIG_ALGORITHM.to_owned(),
            nonce: "0".repeat(64),
        };
        let forged_payload =
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&forged_claims).expect("claims json"));
        let forged_sig = URL_SAFE_NO_PAD.encode(vec![0u8; 3309]);
        let forged_pqt = format!("{PQC_TOKEN_PREFIX}{forged_payload}.{forged_sig}");
        let err = authenticate_bearer_token(&store, &forged_pqt)
            .await
            .expect_err("forged pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(verify_calls.load(Ordering::SeqCst), 0);

        // 2. Valid active unbak_pqt_ token passes hash lookup and calls verify_pqc_token once.
        let future = Timestamp::now() + SignedDuration::from_hours(1);
        let viewer_pqt = inner
            .mint_pqc_session_token(viewer.id, "session", future)
            .await
            .expect("mint viewer pqt");
        let authed = authenticate_bearer_token(&store, viewer_pqt.expose_secret().as_str())
            .await
            .expect("valid pqt must authenticate");
        assert_eq!(authed.id(), viewer.id);
        assert_eq!(verify_calls.load(Ordering::SeqCst), 1);

        // 3. Tampered unbak_pqt_ token fails before PQC verify (unknown hash) and also if hash-present.
        let mut tampered = viewer_pqt.expose_secret().as_str().to_owned();
        let last = tampered.pop().expect("non-empty");
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        let err = authenticate_bearer_token(&store, &tampered)
            .await
            .expect_err("tampered pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(verify_calls.load(Ordering::SeqCst), 1);

        // Even if a tampered token hash existed in the store, PQC verification rejects it uniformly.
        let tampered_hash = hash_bearer_token(&secret_string(tampered.as_str()));
        inner
            .store_token(viewer.id, "tampered-hash", tampered_hash, future)
            .await
            .expect("store tampered hash");
        let err = authenticate_bearer_token(&store, &tampered)
            .await
            .expect_err("hash-registered tampered pqt must still fail PQC verify");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(verify_calls.load(Ordering::SeqCst), 2);

        // 4. UID mismatch between stored token owner and verified PQC claims is rejected uniformly.
        let admin_pqt = inner
            .mint_pqc_session_token(admin.id, "admin-session", future)
            .await
            .expect("mint admin pqt");
        // Overwrite token_hash mapping so the store resolves admin's signed token to viewer.id.
        let admin_hash = hash_bearer_token(&admin_pqt);
        inner
            .store_token(viewer.id, "mismatched-owner", admin_hash, future)
            .await
            .expect("overwrite token owner");
        let err = authenticate_bearer_token(&store, admin_pqt.expose_secret().as_str())
            .await
            .expect_err("uid mismatch must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(verify_calls.load(Ordering::SeqCst), 3);

        // 5. Expired token fails at hash lookup without calling verify_pqc_token.
        let expired_pqt = inner
            .mint_pqc_session_token(
                viewer.id,
                "expired",
                Timestamp::now() - SignedDuration::from_secs(5),
            )
            .await
            .expect("mint expired");
        let err = authenticate_bearer_token(&store, expired_pqt.expose_secret().as_str())
            .await
            .expect_err("expired pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(verify_calls.load(Ordering::SeqCst), 3);

        // 6. Revoked token fails at hash lookup without calling verify_pqc_token.
        inner
            .revoke_user_sessions(&admin_actor, viewer.id)
            .await
            .expect("revoke viewer");
        let err = authenticate_bearer_token(&store, viewer_pqt.expose_secret().as_str())
            .await
            .expect_err("revoked pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(verify_calls.load(Ordering::SeqCst), 3);

        // 7. Deactivated user fails active check before verify_pqc_token even if a token hash exists.
        inner
            .update_user(
                &admin_actor,
                viewer.id,
                UpdateUserRequest {
                    display_name: None,
                    active: Some(false),
                    roles: None,
                    permission_overrides: None,
                },
            )
            .await
            .expect("deactivate viewer");
        let viewer_hash = hash_bearer_token(&viewer_pqt);
        inner
            .store_token(viewer.id, "stale-inactive-token", viewer_hash, future)
            .await
            .expect("store token for inactive user");
        let err = authenticate_bearer_token(&store, viewer_pqt.expose_secret().as_str())
            .await
            .expect_err("inactive user pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(verify_calls.load(Ordering::SeqCst), 3);
    }
}
