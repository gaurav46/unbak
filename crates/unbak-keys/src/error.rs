//! Typed errors for `unbak-keys` (never embedding key material or plaintext).

use thiserror::Error;

/// Errors returned by KEK loading, envelope encryption/decryption, and key retrieval.
///
/// Every variant reports only non-sensitive identifiers (`kek_id`, `secret_id`, file path, or
/// static stage names) and never includes plaintext secret bytes or KEK material.
#[derive(Debug, Error)]
pub enum KeyError {
    /// Requested KEK identifier is not loaded in the [`crate::KekProvider`].
    #[error("KEK `{kek_id}` not found")]
    KekNotFound {
        /// Missing KEK identifier.
        kek_id: String,
    },

    /// Requested secret identifier is not present in the key store.
    #[cfg(feature = "test-support")]
    #[error("secret `{secret_id}` not found")]
    SecretNotFound {
        /// Missing secret identifier.
        secret_id: String,
    },

    /// No active KEK is configured in the [`crate::KekProvider`].
    #[error("no active KEK configured")]
    NoActiveKek,

    /// Loaded or supplied KEK material does not have the required 32-byte length.
    #[error("invalid KEK length for `{kek_id}`: expected 32 bytes, got {actual}")]
    InvalidKekLength {
        /// KEK identifier.
        kek_id: String,
        /// Actual byte count.
        actual: usize,
    },

    /// KEK file could not be parsed or failed structural validation.
    #[error("invalid KEK file `{path}`: {reason}")]
    InvalidKeyFile {
        /// Path to the KEK file.
        path: String,
        /// Value-free parse/validation error detail.
        reason: String,
    },

    /// Environment variable `UNBAK_KEK_FILE` is missing or empty.
    #[error("environment variable `{var}` is not set or empty")]
    MissingEnvVar {
        /// Environment variable name.
        var: &'static str,
    },

    /// KEK file permissions are too permissive on Unix when strict mode is enabled.
    #[error(
        "KEK file `{path}` has insecure permissions (mode {mode:04o}); must not be world-accessible or group-writable"
    )]
    InsecurePermissions {
        /// Path to the KEK file.
        path: String,
        /// Raw Unix permission bits (`mode & 0o7777`).
        mode: u32,
    },

    /// Secret identifier or purpose is empty or malformed.
    #[error("invalid secret metadata: {reason}")]
    InvalidMetadata {
        /// Value-free validation detail.
        reason: &'static str,
    },

    /// Unsupported envelope cipher algorithm or version.
    #[error("unsupported envelope format: algorithm=`{algorithm}`, version={version}")]
    UnsupportedFormat {
        /// Declared algorithm identifier.
        algorithm: String,
        /// Declared envelope version.
        version: u32,
    },

    /// Invalid nonce byte length.
    #[error("invalid nonce length in {context}: expected {expected} bytes, got {actual}")]
    InvalidNonceLength {
        /// Static operation context.
        context: &'static str,
        /// Required length in bytes.
        expected: usize,
        /// Actual length in bytes.
        actual: usize,
    },

    /// AES-256-GCM encryption failed.
    #[error("encryption failed for secret `{secret_id}` during {stage}")]
    EncryptionFailed {
        /// Logical secret identifier.
        secret_id: String,
        /// Static encryption stage (`"secret-encrypt"` or `"dek-wrap"`).
        stage: &'static str,
    },

    /// AES-256-GCM authentication or decryption failed (tampered ciphertext, AAD, nonce, or wrong key).
    #[error("decryption or authentication failed for secret `{secret_id}` during {stage}")]
    DecryptionFailed {
        /// Logical secret identifier.
        secret_id: String,
        /// Static decryption stage (`"dek-unwrap"` or `"secret-decrypt"`).
        stage: &'static str,
    },

    /// OS CSPRNG failed to produce random key or nonce bytes.
    #[error("OS CSPRNG failed to generate random bytes")]
    RngFailed,

    /// Internal lock was poisoned.
    #[cfg(feature = "test-support")]
    #[error("key store lock poisoned")]
    LockPoisoned,

    /// Post-quantum cryptography operation (ML-KEM-768 or ML-DSA-65) failed.
    #[error("post-quantum crypto failed during {stage}: {reason}")]
    PqcCrypto {
        /// Static operation stage (`"ml-kem-encap"`, `"ml-kem-decap"`, `"ml-dsa-sign"`, `"ml-dsa-verify"`, `"hkdf"`).
        stage: &'static str,
        /// Value-free error detail.
        reason: String,
    },

    /// External secret reference syntax is invalid for the selected backend.
    #[error("invalid external secret reference for `{backend}`: {reason}")]
    InvalidExternalRef {
        /// External secret backend identifier.
        backend: &'static str,
        /// Value-free syntax validation failure detail.
        reason: String,
    },

    /// Requested external secret backend is not configured on this instance.
    #[error("external secret backend `{backend}` is not configured: {hint}")]
    ExternalBackendNotConfigured {
        /// External secret backend identifier.
        backend: &'static str,
        /// Actionable operator configuration guidance.
        hint: String,
    },

    /// Access to the referenced external secret was denied by IAM, RBAC, or Vault policy.
    #[error("access denied reading secret from `{backend}`: {hint}")]
    ExternalAccessDenied {
        /// External secret backend identifier.
        backend: &'static str,
        /// Actionable permission remediation guidance (never contains secret values).
        hint: String,
    },

    /// Referenced external secret was not found in the external secret manager.
    #[error("secret reference not found in `{backend}`: {hint}")]
    ExternalSecretNotFound {
        /// External secret backend identifier.
        backend: &'static str,
        /// Actionable reference remediation guidance (never contains secret values).
        hint: String,
    },

    /// Transport, authentication, or payload error from an external secret manager.
    #[error("external secret store `{backend}` failed: {reason}")]
    ExternalStoreError {
        /// External secret backend identifier.
        backend: &'static str,
        /// Redacted, value-free error diagnostic.
        reason: String,
    },

    /// Standard filesystem I/O failure.
    #[error("i/o error during {context}: {source}")]
    Io {
        /// Static operation context.
        context: &'static str,
        /// Underlying OS I/O error.
        #[source]
        source: std::io::Error,
    },
}

/// Convenience result alias for `unbak-keys`.
pub type Result<T> = std::result::Result<T, KeyError>;

impl From<KeyError> for unbak_core::Error {
    fn from(err: KeyError) -> Self {
        match err {
            #[cfg(feature = "test-support")]
            KeyError::SecretNotFound { secret_id } => Self::KeyNotFound { key_id: secret_id },
            KeyError::Io { source, .. } => Self::Io(source),
            #[cfg(feature = "test-support")]
            KeyError::LockPoisoned => Self::bug("key store lock poisoned"),
            other => Self::data("unbak-keys", other.to_string()),
        }
    }
}
