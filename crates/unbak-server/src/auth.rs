//! Local Argon2id password authentication, SHA-256 hashed & NIST FIPS 204 `ML-DSA-65` signed
//! bearer tokens, granular deny-by-default RBAC permissions, and four-eyes approval enforcement.

use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroUsize;
use std::sync::{Arc, LazyLock};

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
use tokio::sync::{OnceCell, Semaphore};
use unbak_core::{Sensitive, Zeroizing};
use unbak_keys::{MlDsa65Keypair, MlDsa65VerifyingKey, PQC_SIG_ALGORITHM, PQC_TOKEN_SIG_CONTEXT};
use uuid::Uuid;

use crate::api::AppState;
use crate::error::{Result, ServerError};
use crate::models::{
    DEFAULT_WORKSPACE_ID, Permission, PermissionEffect, PermissionOverride, Role, UserProfile,
};

/// HTTP request header carrying the target workspace ID or slug.
pub const WORKSPACE_HEADER: &str = "x-unbak-workspace";

/// Redacted, automatically zeroized string buffer for passwords, bearer tokens, and secret hashes.
pub type ZeroizingSecret = Sensitive<Zeroizing<String>>;

/// Wrap a sensitive string inside [`Sensitive`]<[`Zeroizing`]<[`String`]>>.
pub fn secret_string(value: impl Into<String>) -> ZeroizingSecret {
    Sensitive::new(Zeroizing::new(value.into()))
}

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
    resolve_effective_permissions_with_groups(role_permissions, std::iter::empty(), overrides)
}

/// Compute effective permissions combining direct role permissions, inherited group role
/// permissions, and per-user overrides under deny-by-default resolution
/// (`(direct_role_perms U group_role_perms U grants) \ denies`).
///
/// Explicit `deny` overrides unconditionally win over both direct and group-inherited permissions
/// as well as `grant` overrides (ADR 0006 & ADR 0012).
pub fn resolve_effective_permissions_with_groups(
    direct_role_permissions: impl IntoIterator<Item = Permission>,
    group_role_permissions: impl IntoIterator<Item = Permission>,
    overrides: &[PermissionOverride],
) -> Vec<Permission> {
    let mut allowed: BTreeSet<Permission> = direct_role_permissions.into_iter().collect();
    allowed.extend(group_role_permissions);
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

/// Compute effective permissions within a specific workspace boundary combining direct workspace
/// role permissions, group-inherited workspace role permissions, platform administrator
/// permissions (if any), and both global and workspace-scoped per-user overrides under
/// deny-by-default resolution.
///
/// Explicit `deny` overrides (global or workspace-scoped) unconditionally win over all grants
/// and role bindings (ADR 0006 & ADR 0012).
pub fn resolve_workspace_effective_permissions(
    direct_workspace_role_permissions: impl IntoIterator<Item = Permission>,
    group_workspace_role_permissions: impl IntoIterator<Item = Permission>,
    platform_admin_permissions: impl IntoIterator<Item = Permission>,
    global_overrides: &[PermissionOverride],
    workspace_overrides: &[PermissionOverride],
) -> Vec<Permission> {
    let mut allowed: BTreeSet<Permission> = direct_workspace_role_permissions.into_iter().collect();
    allowed.extend(group_workspace_role_permissions);
    allowed.extend(platform_admin_permissions);
    for ov in global_overrides.iter().chain(workspace_overrides.iter()) {
        if ov.effect == PermissionEffect::Grant {
            allowed.insert(ov.permission);
        }
    }
    for ov in global_overrides.iter().chain(workspace_overrides.iter()) {
        if ov.effect == PermissionEffect::Deny {
            allowed.remove(&ov.permission);
        }
    }
    allowed.into_iter().collect()
}

/// Returns `true` if `perm` may be granted to a workspace OAuth2 application.
///
/// Workspace OAuth2 applications are non-human machine principals and are unconditionally
/// prohibited from managing users, roles, or other OAuth2 applications, as well as unmasking
/// raw sensitive data samples (`samples:unmask`).
pub const fn is_oauth_application_allowed_permission(perm: Permission) -> bool {
    !matches!(
        perm,
        Permission::UsersManage
            | Permission::RolesManage
            | Permission::SamplesUnmask
            | Permission::WorkerExecute
    )
}

/// Authenticated token metadata returned by [`crate::store::MetadataStore::authenticate_token`].
#[derive(Debug, Clone)]
pub struct AuthenticatedToken {
    /// Authenticated user or non-human application profile including resolved effective permissions
    /// (already intersected with `explicit_scopes` when present).
    pub profile: UserProfile,
    /// Personal API token ID when authenticated with a personal API token, or `None` for
    /// interactive login sessions and OAuth2 application tokens.
    pub personal_token_id: Option<Uuid>,
    /// Workspace OAuth2 application ID when authenticated with an application-issued bearer token,
    /// or `None` for human sessions and personal API tokens.
    pub oauth_application_id: Option<Uuid>,
    /// Explicit permission scopes pinned on the authenticating token, or `None` for unscoped
    /// tokens and interactive sessions.
    pub explicit_scopes: Option<Vec<Permission>>,
    /// Optional workspace ID pinned on the authenticating personal API token.
    pub pinned_workspace_id: Option<Uuid>,
    /// Expiration timestamp of the authenticating bearer token.
    pub expires_at: Timestamp,
    /// Most recent observed activity timestamp (`last_seen_at`) recorded for the token/session.
    pub last_activity_at: Timestamp,
}

/// Authenticated caller extracted from `Authorization: Bearer <token>`.
#[derive(Debug, Clone)]
pub struct AuthUser {
    /// Authenticated user or non-human application profile including resolved effective permissions.
    pub profile: UserProfile,
    /// Active workspace ID for this request context.
    pub workspace_id: Uuid,
    /// Whether the caller holds an instance-level platform administrator role.
    pub is_platform_admin: bool,
    /// Personal API token ID when authenticated with a personal API token, or `None` for
    /// interactive login sessions and OAuth2 application tokens.
    pub personal_token_id: Option<Uuid>,
    /// Workspace OAuth2 application ID when authenticated with an application-issued bearer token,
    /// or `None` for human sessions and personal API tokens.
    pub oauth_application_id: Option<Uuid>,
    /// Explicit permission scopes pinned on the authenticating token, or `None` for unscoped
    /// tokens and interactive sessions.
    pub explicit_scopes: Option<Vec<Permission>>,
    /// Optional workspace ID pinned on the authenticating personal API token.
    pub pinned_workspace_id: Option<Uuid>,
    /// Expiration timestamp of the authenticating bearer token, when authenticated via a token.
    pub expires_at: Option<Timestamp>,
}

impl AuthUser {
    /// Construct an [`AuthUser`] representing an interactive login session (not a personal API
    /// token or OAuth2 application token).
    pub fn interactive(profile: UserProfile) -> Self {
        let workspace_id = profile.active_workspace_id.unwrap_or(DEFAULT_WORKSPACE_ID);
        let is_platform_admin =
            profile.is_platform_admin || profile.roles.iter().any(|r| r == Role::Admin.as_str());
        Self {
            profile,
            workspace_id,
            is_platform_admin,
            personal_token_id: None,
            oauth_application_id: None,
            explicit_scopes: None,
            pinned_workspace_id: None,
            expires_at: None,
        }
    }

    /// Construct an [`AuthUser`] from an [`AuthenticatedToken`] returned by
    /// [`crate::store::MetadataStore::authenticate_token`].
    pub fn from_authenticated_token(token: AuthenticatedToken) -> Self {
        let workspace_id = token
            .pinned_workspace_id
            .or(token.profile.active_workspace_id)
            .unwrap_or(DEFAULT_WORKSPACE_ID);
        let is_platform_admin = token.oauth_application_id.is_none()
            && (token.profile.is_platform_admin
                || token
                    .profile
                    .roles
                    .iter()
                    .any(|r| r == Role::Admin.as_str()));
        Self {
            profile: token.profile,
            workspace_id,
            is_platform_admin,
            personal_token_id: token.personal_token_id,
            oauth_application_id: token.oauth_application_id,
            explicit_scopes: token.explicit_scopes,
            pinned_workspace_id: token.pinned_workspace_id,
            expires_at: Some(token.expires_at),
        }
    }

    /// Enforce that the caller holds an instance-level platform administrator role.
    ///
    /// # Errors
    /// Returns [`ServerError::Forbidden`] if the caller is not a platform administrator.
    pub fn require_platform_admin(&self) -> Result<()> {
        if self.is_platform_admin && self.oauth_application_id.is_none() {
            Ok(())
        } else {
            Err(ServerError::Forbidden(
                "endpoint requires platform administrator role".to_owned(),
            ))
        }
    }

    /// Returns `true` when the caller authenticated as a workspace OAuth2 application principal.
    pub fn is_oauth_application(&self) -> bool {
        self.oauth_application_id.is_some()
    }
    /// Enforce that the caller authenticated with an interactive login session rather than a
    /// personal API token or workspace OAuth2 application bearer token.
    ///
    /// # Errors
    /// Returns [`ServerError::Forbidden`] when authenticated via a personal API token or OAuth2
    /// application bearer token.
    pub fn require_interactive_session(&self) -> Result<()> {
        if self.oauth_application_id.is_some() {
            Err(ServerError::Forbidden(
                "OAuth2 application tokens cannot access interactive session, personal token, or OAuth2 application management endpoints; use an interactive login session"
                    .to_owned(),
            ))
        } else if self.personal_token_id.is_some() {
            Err(ServerError::Forbidden(
                "personal API tokens cannot manage interactive sessions, personal API tokens, or OAuth2 applications; use an interactive login session"
                    .to_owned(),
            ))
        } else {
            Ok(())
        }
    }

    /// Principal UUID (human user ID or workspace OAuth2 application ID).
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

    /// Returns `true` if the user's resolved effective permission set includes `perm`.
    pub fn has_permission(&self, perm: Permission) -> bool {
        if self.oauth_application_id.is_some() && !is_oauth_application_allowed_permission(perm) {
            return false;
        }
        if perm.is_platform_only() && self.pinned_workspace_id.is_some() {
            return false;
        }
        self.profile.permissions.contains(&perm)
    }

    /// Returns `true` if the user holds at least one permission in `allowed`.
    pub fn has_any_permission(&self, allowed: &[Permission]) -> bool {
        allowed.iter().any(|p| self.has_permission(*p))
    }

    /// Primary role label for audit logging (prefers highest-privilege built-in role, then custom).
    pub fn primary_role_label(&self) -> String {
        if self.oauth_application_id.is_some() {
            return "oauth_application".to_owned();
        }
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
}

/// Verify a previously hashed bearer token against [`crate::store::MetadataStore`] using only its
/// SHA-256 hash and live user status, without re-running `ML-DSA-65` signature verification.
///
/// Intended for steady-state WebSocket session revalidation (`Ping`, periodic `recheck_interval`,
/// `Lagged`, and targeted auth-event rechecks) after initial authentication or in-band
/// `WsClientFrame::Auth` rotation has already passed full cryptographic verification.
///
/// # Errors
/// Returns [`ServerError::Unauthorized`] if the token hash is unknown, revoked, expired, or
/// belongs to a deactivated user.
pub async fn authenticate_token_hash(
    store: &dyn crate::store::MetadataStore,
    token_hash: &[u8; 32],
    inactivity_timeout_secs: u64,
    touch_activity: bool,
) -> Result<AuthUser> {
    let token = store
        .authenticate_token(token_hash, inactivity_timeout_secs, touch_activity)
        .await?;
    if !token.profile.active {
        return Err(ServerError::Unauthorized(
            "invalid or expired bearer token".to_owned(),
        ));
    }
    let is_interactive_session =
        token.personal_token_id.is_none() && token.oauth_application_id.is_none();
    if is_interactive_session && inactivity_timeout_secs > 0 {
        let now = Timestamp::now();
        let expired = i64::try_from(inactivity_timeout_secs)
            .ok()
            .and_then(|secs| {
                token
                    .last_activity_at
                    .checked_add(jiff::SignedDuration::from_secs(secs))
                    .ok()
            })
            .is_none_or(|deadline| deadline <= now);
        if expired {
            return Err(ServerError::Unauthorized(
                "invalid or expired bearer token".to_owned(),
            ));
        }
    }
    Ok(AuthUser::from_authenticated_token(token))
}

/// Verify a raw bearer token (SHA-256 hash revocation state in [`crate::store::MetadataStore`]
/// followed unconditionally by FIPS 204 `ML-DSA-65` signature verification).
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
    inactivity_timeout_secs: u64,
) -> Result<AuthUser> {
    if raw_token.is_empty() {
        return Err(ServerError::Unauthorized("empty bearer token".to_owned()));
    }

    let token = secret_string(raw_token);
    let token_hash = hash_bearer_token(&token);
    let auth_user =
        authenticate_token_hash(store, &token_hash, inactivity_timeout_secs, true).await?;
    let verified_uid = store.verify_pqc_token(&token).await?;
    if verified_uid != auth_user.id() {
        return Err(ServerError::Unauthorized(
            "invalid or expired bearer token".to_owned(),
        ));
    }
    Ok(auth_user)
}

fn extract_bearer_token(parts: &Parts) -> Result<&str> {
    let header = parts
        .headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| {
            ServerError::Unauthorized("missing Authorization Bearer header".to_owned())
        })?;

    header.strip_prefix("Bearer ").ok_or_else(|| {
        ServerError::Unauthorized("Authorization header must use Bearer scheme".to_owned())
    })
}

/// Authenticated caller extracted from `Authorization: Bearer <token>` without enforcing
/// `X-Unbak-Workspace` access.
///
/// Used by workspace-agnostic endpoints (`GET /api/workspaces`, `POST /api/auth/logout`) so
/// authenticated users can discover accessible workspaces or sign out even when their active
/// workspace membership was revoked or the workspace was archived.
#[derive(Debug, Clone)]
pub struct AuthenticatedSessionUser(pub AuthUser);

impl FromRequestParts<AppState> for AuthenticatedSessionUser {
    type Rejection = ServerError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self> {
        let raw_token = extract_bearer_token(parts)?;
        let inactivity_timeout_secs = state
            .runtime_settings_snapshot()
            .session_inactivity_timeout_secs;
        let auth_user =
            authenticate_bearer_token(state.store.as_ref(), raw_token, inactivity_timeout_secs)
                .await?;
        Ok(Self(auth_user))
    }
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ServerError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self> {
        let raw_token = extract_bearer_token(parts)?;

        let requested_workspace = parts
            .headers
            .get(WORKSPACE_HEADER)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| !v.is_empty());

        let inactivity_timeout_secs = state
            .runtime_settings_snapshot()
            .session_inactivity_timeout_secs;
        let auth_user =
            authenticate_bearer_token(state.store.as_ref(), raw_token, inactivity_timeout_secs)
                .await?;
        state
            .store
            .resolve_workspace_context(&auth_user, requested_workspace)
            .await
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
    static SEMAPHORE: LazyLock<Arc<Semaphore>> =
        LazyLock::new(|| Arc::new(Semaphore::new(argon2_max_concurrency())));
    &SEMAPHORE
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
/// Prefer [`Argon2Limiter::try_verify_password_async`] inside async handlers to avoid blocking
/// Tokio worker threads and to shed excess concurrent verification load.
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

static DUMMY_PASSWORD_HASH: OnceCell<String> = OnceCell::const_new();

/// Return a cached valid Argon2id PHC hash used for dummy verification when a username is missing
/// or inactive, equalizing login timing against account-enumeration attacks.
///
/// Computes the cached hash once via [`hash_password_async`] under the bounded waiting
/// concurrency semaphore, serialized so concurrent first callers cannot run duplicate hashes.
///
/// # Errors
/// Returns [`ServerError::Crypto`] or [`ServerError::Internal`] on hashing failure.
pub async fn dummy_password_hash_async() -> Result<ZeroizingSecret> {
    let stored = DUMMY_PASSWORD_HASH
        .get_or_try_init(|| async {
            let dummy_secret = secret_string("unbak-dummy-timing-equalization-sentinel");
            hash_password_async(dummy_secret).await
        })
        .await?;
    Ok(secret_string(stored.as_str()))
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

    let sig_bytes = signing_key
        .sign_raw_with_context(PQC_TOKEN_SIG_CONTEXT, payload_b64.as_bytes())
        .map_err(|e| ServerError::Crypto(format!("ML-DSA-65 token sign failed: {e}")))?;
    let sig_b64url = URL_SAFE_NO_PAD.encode(&sig_bytes);
    let sig_std_b64 = STANDARD.encode(&sig_bytes);

    let encoded = format!("{PQC_TOKEN_PREFIX}{payload_b64}.{sig_b64url}");
    Ok((secret_string(encoded), sig_std_b64))
}

fn parse_pqc_bearer_token(token: &ZeroizingSecret) -> Result<(&str, &str, PqcTokenClaims)> {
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

    Ok((payload_b64, sig_b64url, claims))
}

/// Verify the `ML-DSA-65` signature and expiration of a `unbak_pqt_...` bearer token against the
/// map of active and retired pre-decoded token-signing verifying keys.
///
/// # Errors
/// Returns [`ServerError::Unauthorized`] if the token format, signature, key ID, or expiry is invalid.
pub fn verify_pqc_bearer_token_decoded<K: AsRef<MlDsa65VerifyingKey>>(
    token: &ZeroizingSecret,
    verifying_keys: &BTreeMap<String, K>,
) -> Result<Uuid> {
    let (payload_b64, sig_b64url, claims) = parse_pqc_bearer_token(token)?;

    let key = verifying_keys
        .get(&claims.kid)
        .ok_or_else(|| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;

    let sig_bytes = URL_SAFE_NO_PAD
        .decode(sig_b64url)
        .map_err(|_| ServerError::Unauthorized("invalid or expired bearer token".to_owned()))?;

    key.as_ref()
        .verify_raw(PQC_TOKEN_SIG_CONTEXT, payload_b64.as_bytes(), &sig_bytes)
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

/// Derive a domain-separated SHA-256 selection tag for a high-entropy (192-bit CSPRNG) OAuth2
/// `client_secret` bound to `app_id`.
///
/// Used solely to pick whether to verify against the primary or previous Argon2id hash during a
/// rotation overlap window so every exchange performs exactly one Argon2id verification (no
/// 1x vs 2x timing oracle). Never used as a substitute for Argon2id verification.
pub(crate) fn oauth_secret_tag(app_id: Uuid, secret: &ZeroizingSecret) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"unbak:oauth_secret_tag:v1\0");
    hasher.update(app_id.as_bytes());
    hasher.update(secret.expose_secret().as_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

#[cfg(test)]
mod tests {
    use jiff::SignedDuration;

    use super::*;

    #[tokio::test]
    async fn argon2_hash_and_verify_async_round_trip() {
        let pw = secret_string("synthetic-test-passphrase-99");
        let hash = hash_password_async(pw).await.expect("hash password");
        assert!(hash.starts_with("$argon2id$"));

        let limiter = Argon2Limiter::default();
        limiter
            .try_verify_password_async(
                secret_string("synthetic-test-passphrase-99"),
                secret_string(hash.clone()),
            )
            .await
            .expect("verify correct password");

        let err = limiter
            .try_verify_password_async(secret_string("wrong-passphrase"), secret_string(hash))
            .await
            .expect_err("wrong password must fail");
        assert!(matches!(err, ServerError::Unauthorized(ref m) if m == "invalid credentials"));
    }

    #[test]
    fn bearer_token_generation_pqc_signing_and_hashing() {
        let kp = MlDsa65Keypair::generate("pqc-tok-test-1").expect("ml-dsa key");
        let mut keys = BTreeMap::new();
        keys.insert(kp.key_id().to_owned(), kp.verifying_key());
        let uid = Uuid::new_v4();
        let exp = Timestamp::now() + SignedDuration::from_hours(1);
        let (pqc_tok, sig_std_b64) = mint_pqc_bearer_token(&kp, uid, exp).expect("mint pqc token");
        let (pqc_tok_2, _) = mint_pqc_bearer_token(&kp, uid, exp).expect("mint pqc token 2");
        assert!(pqc_tok.expose_secret().starts_with(PQC_TOKEN_PREFIX));
        assert_eq!(format!("{pqc_tok}"), "<redacted>");
        assert!(!sig_std_b64.is_empty());

        let h1 = hash_bearer_token(&pqc_tok);
        let h2 = hash_bearer_token(&pqc_tok_2);
        assert!(token_hashes_equal(&h1, &h1));
        assert!(!token_hashes_equal(&h1, &h2));

        // Second tuple element must remain standard base64 for backward compatibility.
        let decoded_sig = STANDARD
            .decode(&sig_std_b64)
            .expect("second tuple return must be standard base64");
        assert!(!decoded_sig.is_empty());

        let verified_uid =
            verify_pqc_bearer_token_decoded(&pqc_tok, &keys).expect("pre-decoded verify");
        assert_eq!(verified_uid, uid);

        // Tampering with the token payload or signature fails verification.
        let mut tampered = pqc_tok.expose_secret().as_str().to_owned();
        let last = tampered.pop().expect("non-empty");
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        assert!(verify_pqc_bearer_token_decoded(&secret_string(tampered), &keys).is_err());

        // Expired token is rejected.
        let expired_at = Timestamp::now() - SignedDuration::from_secs(10);
        let (exp_tok, _) = mint_pqc_bearer_token(&kp, uid, expired_at).expect("mint expired");
        assert!(verify_pqc_bearer_token_decoded(&exp_tok, &keys).is_err());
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
        let user = AuthUser::interactive(UserProfile {
            active_workspace_id: None,
            is_platform_admin: false,
            id: Uuid::new_v4(),
            username: "empty_roles".to_owned(),
            display_name: "Empty".to_owned(),
            email: None,
            roles: vec![],
            groups: vec![],
            permissions: vec![Permission::CatalogRead],
            permission_overrides: vec![],
            active: true,
            active_sessions: 0,
            auth_source: crate::models::AuthSource::Local,
            sso_issuer: None,
            provisioning_source: crate::models::ProvisioningSource::Local,
            scim_external_id: None,
            created_at: Timestamp::now(),
        });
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

    #[tokio::test]
    async fn dummy_password_hash_async_concurrent_callers_share_cached_value() {
        const CALLERS: usize = 8;
        let barrier = Arc::new(tokio::sync::Barrier::new(CALLERS));
        let mut handles = Vec::with_capacity(CALLERS);
        for _ in 0..CALLERS {
            let barrier = Arc::clone(&barrier);
            handles.push(tokio::spawn(async move {
                barrier.wait().await;
                dummy_password_hash_async()
                    .await
                    .expect("concurrent dummy_password_hash_async must succeed")
            }));
        }

        let mut results = Vec::with_capacity(CALLERS);
        for handle in handles {
            results.push(handle.await.expect("join dummy hash task"));
        }

        let first = results[0].expose_secret().as_str();
        assert!(first.starts_with("$argon2id$"));
        for result in &results[1..] {
            assert_eq!(result.expose_secret().as_str(), first);
        }
    }

    #[tokio::test]
    async fn authenticate_bearer_token_checks_hash_before_pqc_and_enforces_uid_match() {
        use crate::models::UpdateUserRequest;
        use crate::store::{MetadataStore, SessionClientMetadata};
        use crate::{InMemoryStore, NewUser};

        let store = InMemoryStore::new();

        let pw_hash = hash_password_async(secret_string("synthetic-auth-pass-1"))
            .await
            .expect("hash");
        let admin = store
            .create_user(NewUser {
                username: "auth.admin".to_owned(),
                display_name: "Auth Admin".to_owned(),
                password_hash: pw_hash.clone(),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let viewer = store
            .create_user(NewUser {
                username: "auth.viewer".to_owned(),
                display_name: "Auth Viewer".to_owned(),
                password_hash: pw_hash,
                roles: vec![Role::Viewer],
            })
            .await
            .expect("create viewer");
        let admin_actor = AuthUser::interactive(admin.clone());

        // 1. Unknown forged unbak_pqt_ token fails at hash lookup without invoking verify_pqc_token.
        let keys = store.pqc_public_keys().await.expect("pqc keys");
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
        let err = authenticate_bearer_token(&store, &forged_pqt, 0)
            .await
            .expect_err("forged pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(store.pqc_verify_count(), 0);

        // 2. Valid active unbak_pqt_ token passes hash lookup and calls verify_pqc_token once.
        let future = Timestamp::now() + SignedDuration::from_hours(1);
        let viewer_pqt = store
            .mint_pqc_session_token_with_metadata(
                viewer.id,
                "session",
                future,
                SessionClientMetadata::default(),
            )
            .await
            .expect("mint viewer pqt");
        let authed = authenticate_bearer_token(&store, viewer_pqt.expose_secret().as_str(), 0)
            .await
            .expect("valid pqt must authenticate");
        assert_eq!(authed.id(), viewer.id);
        assert_eq!(store.pqc_verify_count(), 1);

        // 3. Tampered unbak_pqt_ token fails before PQC verify (unknown hash) and also if hash-present.
        let mut tampered = viewer_pqt.expose_secret().as_str().to_owned();
        let last = tampered.pop().expect("non-empty");
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        let err = authenticate_bearer_token(&store, &tampered, 0)
            .await
            .expect_err("tampered pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(store.pqc_verify_count(), 1);

        // Even if a tampered token hash existed in the store, PQC verification rejects it uniformly.
        let tampered_hash = hash_bearer_token(&secret_string(tampered.as_str()));
        store
            .store_token(viewer.id, tampered_hash, future)
            .await
            .expect("store tampered hash");
        let err = authenticate_bearer_token(&store, &tampered, 0)
            .await
            .expect_err("hash-registered tampered pqt must still fail PQC verify");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(store.pqc_verify_count(), 2);

        // 4. UID mismatch between stored token owner and verified PQC claims is rejected uniformly.
        let admin_pqt = store
            .mint_pqc_session_token_with_metadata(
                admin.id,
                "admin-session",
                future,
                SessionClientMetadata::default(),
            )
            .await
            .expect("mint admin pqt");
        // Overwrite token_hash mapping so the store resolves admin's signed token to viewer.id.
        let admin_hash = hash_bearer_token(&admin_pqt);
        store
            .store_token(viewer.id, admin_hash, future)
            .await
            .expect("overwrite token owner");
        let err = authenticate_bearer_token(&store, admin_pqt.expose_secret().as_str(), 0)
            .await
            .expect_err("uid mismatch must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(store.pqc_verify_count(), 3);

        // 5. Expired token fails at hash lookup without calling verify_pqc_token.
        let expired_pqt = store
            .mint_pqc_session_token_with_metadata(
                viewer.id,
                "expired",
                Timestamp::now() - SignedDuration::from_secs(5),
                SessionClientMetadata::default(),
            )
            .await
            .expect("mint expired");
        let err = authenticate_bearer_token(&store, expired_pqt.expose_secret().as_str(), 0)
            .await
            .expect_err("expired pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(store.pqc_verify_count(), 3);

        // 6. Revoked token fails at hash lookup without calling verify_pqc_token.
        store
            .revoke_user_sessions(&admin_actor, viewer.id)
            .await
            .expect("revoke viewer");
        let err = authenticate_bearer_token(&store, viewer_pqt.expose_secret().as_str(), 0)
            .await
            .expect_err("revoked pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(store.pqc_verify_count(), 3);

        // 7. Deactivated user fails active check before verify_pqc_token even if a token hash exists.
        store
            .update_user(
                &admin_actor,
                viewer.id,
                UpdateUserRequest {
                    display_name: None,
                    email: None,
                    active: Some(false),
                    roles: None,
                    permission_overrides: None,
                },
            )
            .await
            .expect("deactivate viewer");
        let viewer_hash = hash_bearer_token(&viewer_pqt);
        store
            .store_token(viewer.id, viewer_hash, future)
            .await
            .expect("store token for inactive user");
        let err = authenticate_bearer_token(&store, viewer_pqt.expose_secret().as_str(), 0)
            .await
            .expect_err("inactive user pqt must fail");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(store.pqc_verify_count(), 3);

        // 8. Non-PQC token hash seeded for an active user is still rejected by PQC verification.
        let non_pqc_tok = format!("nonpqc_seeded_{}", "a".repeat(64));
        let non_pqc_hash = hash_bearer_token(&secret_string(non_pqc_tok.as_str()));
        store
            .store_token(admin.id, non_pqc_hash, future)
            .await
            .expect("store non-pqc hash");
        let err = authenticate_bearer_token(&store, &non_pqc_tok, 0)
            .await
            .expect_err("non-pqc token must be rejected even when hash is present");
        assert!(
            matches!(err, ServerError::Unauthorized(ref m) if m == "invalid or expired bearer token")
        );
        assert_eq!(store.pqc_verify_count(), 4);
    }

    #[tokio::test]
    async fn authenticate_token_hash_checks_hash_and_active_without_pqc_verify() {
        use crate::models::{Role, UpdateUserRequest};
        use crate::store::{MetadataStore as _, NewUser, SessionClientMetadata};
        use crate::store_memory::InMemoryStore;
        use jiff::SignedDuration;

        let store = InMemoryStore::new();
        let admin = store
            .create_user(NewUser {
                username: "hash.admin".to_owned(),
                display_name: "Hash Admin".to_owned(),
                password_hash: hash_password(&secret_string("admin-pass-123")).expect("hash"),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let viewer = store
            .create_user(NewUser {
                username: "hash.viewer".to_owned(),
                display_name: "Hash Viewer".to_owned(),
                password_hash: hash_password(&secret_string("viewer-pass-123")).expect("hash"),
                roles: vec![Role::Viewer],
            })
            .await
            .expect("create viewer");
        let admin_actor = AuthUser::interactive(admin);
        let future = Timestamp::now() + SignedDuration::from_hours(1);

        let token = store
            .mint_pqc_session_token_with_metadata(
                viewer.id,
                "ws-session",
                future,
                SessionClientMetadata::default(),
            )
            .await
            .expect("mint token");
        let token_hash = hash_bearer_token(&token);

        // Valid active token authenticates in O(1) without calling verify_pqc_token.
        let authed = authenticate_token_hash(&store, &token_hash, 0, false)
            .await
            .expect("valid hash must authenticate");
        assert_eq!(authed.id(), viewer.id);
        assert_eq!(store.pqc_verify_count(), 0);
        assert_eq!(store.token_auth_count(), 1);

        // Unknown hash fails without calling verify_pqc_token.
        assert!(matches!(
            authenticate_token_hash(&store, &[0xAB; 32], 0, false).await,
            Err(ServerError::Unauthorized(_))
        ));
        assert_eq!(store.pqc_verify_count(), 0);

        // Expired token fails without calling verify_pqc_token.
        let expired = store
            .mint_pqc_session_token_with_metadata(
                viewer.id,
                "expired",
                Timestamp::now() - SignedDuration::from_secs(5),
                SessionClientMetadata::default(),
            )
            .await
            .expect("mint expired");
        let expired_hash = hash_bearer_token(&expired);
        assert!(matches!(
            authenticate_token_hash(&store, &expired_hash, 0, false).await,
            Err(ServerError::Unauthorized(_))
        ));
        assert_eq!(store.pqc_verify_count(), 0);

        // Revoked token fails without calling verify_pqc_token.
        store
            .revoke_user_sessions(&admin_actor, viewer.id)
            .await
            .expect("revoke");
        assert!(matches!(
            authenticate_token_hash(&store, &token_hash, 0, false).await,
            Err(ServerError::Unauthorized(_))
        ));
        assert_eq!(store.pqc_verify_count(), 0);

        // Deactivated user is rejected even if a token hash exists in the store.
        store
            .update_user(
                &admin_actor,
                viewer.id,
                UpdateUserRequest {
                    display_name: None,
                    email: None,
                    active: Some(false),
                    roles: None,
                    permission_overrides: None,
                },
            )
            .await
            .expect("deactivate viewer");
        store
            .store_token(viewer.id, token_hash, future)
            .await
            .expect("store inactive hash");
        assert!(matches!(
            authenticate_token_hash(&store, &token_hash, 0, false).await,
            Err(ServerError::Unauthorized(_))
        ));
        assert_eq!(store.pqc_verify_count(), 0);
    }

    #[tokio::test]
    async fn interactive_session_enforces_sliding_idle_timeout_and_throttled_refresh() {
        use crate::models::{CreateApiTokenRequest, CreateOAuthApplicationRequest, Role};
        use crate::store::{MetadataStore as _, NewUser, SessionClientMetadata};
        use crate::store_memory::InMemoryStore;
        use jiff::SignedDuration;

        let store = InMemoryStore::new();
        let admin = store
            .create_user(NewUser {
                username: "idle.admin".to_owned(),
                display_name: "Idle Admin".to_owned(),
                password_hash: hash_password(&secret_string("admin-pass-123")).expect("hash"),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let admin_actor = AuthUser::interactive(admin.clone());
        let future = Timestamp::now() + SignedDuration::from_hours(12);

        // 1. Mint interactive session token.
        let session_tok = store
            .mint_pqc_session_token_with_metadata(
                admin.id,
                "idle-session",
                future,
                SessionClientMetadata::default(),
            )
            .await
            .expect("mint interactive session");
        let session_hash = hash_bearer_token(&session_tok);

        // With inactivity timeout = 120s, effective throttle = min(300, 120 / 4).max(1) = 30s.
        // Backdate last_seen_at by 45s (past throttle, within timeout).
        let backdated_45s = Timestamp::now() - SignedDuration::from_secs(45);
        assert!(
            store
                .set_token_last_seen_at_for_test(&session_hash, backdated_45s)
                .expect("backdate 45s")
        );

        // Passive revalidation (touch_activity = false) succeeds but must NOT extend last_seen_at.
        let passive = store
            .authenticate_token(&session_hash, 120, false)
            .await
            .expect("passive auth within idle window");
        assert_eq!(passive.last_activity_at, backdated_45s);

        // Active request (touch_activity = true) refreshes last_activity_at past backdated_45s.
        let active = store
            .authenticate_token(&session_hash, 120, true)
            .await
            .expect("active auth refreshes activity");
        assert!(
            active.last_activity_at > backdated_45s,
            "expected active auth to refresh last_activity_at"
        );

        // Backdate beyond the 120s inactivity timeout -> rejected with Unauthorized.
        let expired_idle = Timestamp::now() - SignedDuration::from_secs(125);
        assert!(
            store
                .set_token_last_seen_at_for_test(&session_hash, expired_idle)
                .expect("backdate 125s")
        );
        assert!(matches!(
            authenticate_token_hash(&store, &session_hash, 120, true).await,
            Err(ServerError::Unauthorized(_))
        ));
        assert!(matches!(
            authenticate_token_hash(&store, &session_hash, 120, false).await,
            Err(ServerError::Unauthorized(_))
        ));
        // When inactivity timeout is disabled (0), the same session remains valid.
        assert!(
            authenticate_token_hash(&store, &session_hash, 0, false)
                .await
                .is_ok()
        );

        // 2. Personal API tokens are exempt from idle logoff.
        let pat = store
            .create_personal_api_token(
                &admin_actor,
                CreateApiTokenRequest {
                    name: "ci-pat".to_owned(),
                    expires_in_days: 7,
                    scopes: Some(vec![Permission::CatalogRead]),
                    workspace_id: None,
                },
            )
            .await
            .expect("create pat");
        let pat_hash = hash_bearer_token(&secret_string(&pat.access_token));
        assert!(
            store
                .set_token_last_seen_at_for_test(&pat_hash, expired_idle)
                .expect("backdate pat")
        );
        let pat_auth = authenticate_token_hash(&store, &pat_hash, 60, true)
            .await
            .expect("personal API token must be exempt from idle timeout");
        assert_eq!(pat_auth.personal_token_id, Some(pat.token.id));

        // 3. OAuth2 application tokens are exempt from idle logoff.
        let created_app = store
            .create_oauth_application(
                &admin_actor,
                CreateOAuthApplicationRequest {
                    name: "ci-oauth".to_owned(),
                    description: None,
                    scopes: vec![Permission::CatalogRead],
                    token_ttl_minutes: Some(60),
                },
            )
            .await
            .expect("create oauth app");
        let oauth_tok = store
            .exchange_oauth_client_credentials(
                &created_app.application.client_id,
                secret_string(&created_app.client_secret),
                None,
            )
            .await
            .expect("issue oauth token");
        let oauth_hash = hash_bearer_token(&secret_string(&oauth_tok.access_token));
        assert!(
            store
                .set_token_last_seen_at_for_test(&oauth_hash, expired_idle)
                .expect("backdate oauth")
        );
        let oauth_auth = authenticate_token_hash(&store, &oauth_hash, 60, true)
            .await
            .expect("OAuth2 app token must be exempt from idle timeout");
        assert_eq!(
            oauth_auth.oauth_application_id,
            Some(created_app.application.id)
        );
    }

    #[test]
    fn resolve_effective_permissions_with_groups_unions_roles_and_enforces_deny_precedence() {
        let direct = vec![Permission::CatalogRead, Permission::PipelinesDryRun];
        let group = vec![
            Permission::CatalogRead,
            Permission::PipelinesManage,
            Permission::PoliciesAuthor,
            Permission::PoliciesApprove,
            Permission::SamplesUnmask,
        ];
        let overrides = vec![
            PermissionOverride {
                permission: Permission::AuditRead,
                effect: PermissionEffect::Grant,
                reason: "temporary audit review".to_owned(),
            },
            PermissionOverride {
                permission: Permission::PoliciesApprove,
                effect: PermissionEffect::Deny,
                reason: "SoD restriction".to_owned(),
            },
            PermissionOverride {
                permission: Permission::PipelinesManage,
                effect: PermissionEffect::Deny,
                reason: String::new(),
            },
        ];

        let effective = resolve_effective_permissions_with_groups(direct, group, &overrides);

        assert!(effective.contains(&Permission::CatalogRead));
        assert!(effective.contains(&Permission::PipelinesDryRun));
        assert!(effective.contains(&Permission::PoliciesAuthor));
        assert!(effective.contains(&Permission::SamplesUnmask));
        assert!(effective.contains(&Permission::AuditRead));
        // Explicit denies override group-inherited permissions.
        assert!(!effective.contains(&Permission::PoliciesApprove));
        assert!(!effective.contains(&Permission::PipelinesManage));
    }
}
