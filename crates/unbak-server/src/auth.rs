//! Local Argon2id password authentication, SHA-256 hashed bearer tokens, per-endpoint RBAC,
//! and four-eyes approval enforcement.

use std::sync::OnceLock;

use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use argon2::{Algorithm, Argon2, Params, Version};
use axum::extract::FromRequestParts;
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use unbak_core::{Sensitive, Zeroizing};
use uuid::Uuid;

use crate::api::AppState;
use crate::error::{Result, ServerError};
use crate::models::{Role, UserProfile};

/// Redacted, automatically zeroized string buffer for passwords, bearer tokens, and secret hashes.
pub type ZeroizingSecret = Sensitive<Zeroizing<String>>;

/// Wrap a sensitive string inside [`Sensitive`]<[`Zeroizing`]<[`String`]>>.
pub fn secret_string(value: impl Into<String>) -> ZeroizingSecret {
    Sensitive::new(Zeroizing::new(value.into()))
}

/// Token prefix for unbak bearer tokens so static scanners can identify leaked tokens.
pub const TOKEN_PREFIX: &str = "unbak_tok_";

/// Authenticated caller extracted from `Authorization: Bearer <token>`.
#[derive(Debug, Clone)]
pub struct AuthUser {
    /// Authenticated user profile including all assigned roles.
    pub profile: UserProfile,
}

impl AuthUser {
    /// User UUID.
    pub fn id(&self) -> Uuid {
        self.profile.id
    }

    /// Returns `true` if the user holds `role`.
    pub fn has_role(&self, role: Role) -> bool {
        self.profile.roles.contains(&role)
    }

    /// Returns `true` if the user holds at least one role in `allowed`.
    pub fn has_any_role(&self, allowed: &[Role]) -> bool {
        allowed.iter().any(|r| self.has_role(*r))
    }

    /// Primary role label for audit logging (prefers highest-privilege assigned role).
    pub fn primary_role_label(&self) -> &'static str {
        for role in [
            Role::Admin,
            Role::Approver,
            Role::Operator,
            Role::DataSteward,
            Role::Viewer,
        ] {
            if self.has_role(role) {
                return role.as_str();
            }
        }
        "viewer"
    }

    /// Enforce that the caller holds at least one role in `allowed`.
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

        if raw_token.is_empty() {
            return Err(ServerError::Unauthorized("empty bearer token".to_owned()));
        }

        let token = secret_string(raw_token);
        let token_hash = hash_bearer_token(&token);
        let profile = state.store.authenticate_token(&token_hash).await?;
        if !profile.active {
            return Err(ServerError::Unauthorized(
                "invalid or expired bearer token".to_owned(),
            ));
        }
        Ok(Self { profile })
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

/// Offload Argon2id password hashing onto Tokio's blocking thread pool.
///
/// # Errors
/// Returns [`ServerError::Crypto`] if hashing fails or [`ServerError::Internal`] if the blocking
/// task fails to join.
pub async fn hash_password_async(password: ZeroizingSecret) -> Result<String> {
    tokio::task::spawn_blocking(move || hash_password(&password))
        .await
        .map_err(|e| ServerError::Internal(format!("password hash task failed: {e}")))?
}

/// Verify a plaintext password against a stored PHC-format Argon2id hash (synchronous helper).
///
/// Prefer [`verify_password_async`] inside async handlers to avoid blocking Tokio worker threads.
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

/// Offload Argon2id password verification onto Tokio's blocking thread pool.
///
/// # Errors
/// Returns [`ServerError::Unauthorized`] with a uniform `"invalid credentials"` message if
/// verification fails.
pub async fn verify_password_async(
    password: ZeroizingSecret,
    stored_phc_hash: ZeroizingSecret,
) -> Result<()> {
    tokio::task::spawn_blocking(move || verify_password(&password, stored_phc_hash.expose_secret()))
        .await
        .map_err(|e| ServerError::Internal(format!("password verify task failed: {e}")))?
}

/// Return a cached valid Argon2id PHC hash used for dummy verification when a username is missing
/// or inactive, equalizing login timing against account-enumeration attacks.
pub fn dummy_password_hash() -> Result<ZeroizingSecret> {
    static DUMMY: OnceLock<String> = OnceLock::new();
    if let Some(existing) = DUMMY.get() {
        return Ok(secret_string(existing.as_str()));
    }
    let dummy_secret = secret_string("unbak-dummy-timing-equalization-sentinel");
    let computed = hash_password(&dummy_secret)?;
    let stored = DUMMY.get_or_init(|| computed);
    Ok(secret_string(stored.as_str()))
}

/// Generate a cryptographically random bearer token (`unbak_tok_<64 hex chars>`) wrapped in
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
    use super::*;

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
    fn bearer_token_generation_and_hashing() {
        let t1 = generate_bearer_token().expect("token 1");
        let t2 = generate_bearer_token().expect("token 2");
        assert!(t1.expose_secret().starts_with(TOKEN_PREFIX));
        assert_eq!(format!("{t1}"), "<redacted>");

        let h1 = hash_bearer_token(&t1);
        let h2 = hash_bearer_token(&t2);
        assert!(token_hashes_equal(&h1, &h1));
        assert!(!token_hashes_equal(&h1, &h2));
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
    fn primary_role_fallback_malformed_hash_and_dummy_hash_cache() {
        let user = AuthUser {
            profile: UserProfile {
                id: Uuid::new_v4(),
                username: "empty_roles".to_owned(),
                display_name: "Empty".to_owned(),
                roles: vec![],
                active: true,
                created_at: jiff::Timestamp::now(),
            },
        };
        assert_eq!(user.primary_role_label(), "viewer");

        let err = verify_password(&secret_string("pw"), "not-a-valid-phc-hash")
            .expect_err("malformed PHC hash must fail");
        assert!(matches!(err, ServerError::Unauthorized(_)));

        let d1 = dummy_password_hash().expect("dummy 1");
        let d2 = dummy_password_hash().expect("dummy 2 cached");
        assert_eq!(d1.expose_secret().as_str(), d2.expose_secret().as_str());
    }
}
