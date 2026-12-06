//! The `KeyProvider` contract (ADR 0008).

use std::fmt;

use async_trait::async_trait;
use zeroize::Zeroizing;

use crate::error::Result;
use crate::sensitive::REDACTED;

/// What a key is for. The purpose is part of the key's identity and of its encryption's
/// associated data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[non_exhaustive]
pub enum KeyPurpose {
    /// Deterministic tokenization (HMAC / FPE).
    Tokenization,
    /// Per-entity date shifting.
    DateShift,
    /// Seed for consistent fakes.
    FakeSeed,
    /// Backup encryption certificate or private key.
    BackupCertificate,
    /// Connection credential.
    ConnectionCredential,
}

/// Names one key. Ids are metadata and may be logged; key material never is.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct KeyId {
    /// What the key is for.
    pub purpose: KeyPurpose,
    /// The key's name or id in the key store.
    pub name: String,
}

/// Unwrapped key bytes. Zeroized on drop; not `Clone`; `Debug` prints `<redacted>`.
///
/// Memory locking (`mlock`) is the job of `unbak-keys` (ADR 0008), which produces these.
///
/// ```
/// use unbak_core::KeyMaterial;
///
/// let key = KeyMaterial::new(vec![7_u8; 32]);
/// assert_eq!(key.len(), 32);
/// assert_eq!(format!("{key:?}"), "<redacted>");
/// ```
pub struct KeyMaterial(Zeroizing<Vec<u8>>);

impl KeyMaterial {
    /// Takes ownership of key bytes; they are zeroized when this value drops.
    #[must_use]
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// Borrows the key bytes. Never copy them into a plain `Vec`, `String` or log.
    #[must_use]
    pub fn expose(&self) -> &[u8] {
        &self.0
    }

    /// Key length in bytes.
    #[must_use]
    pub fn len(&self) -> usize {
        self.0.len()
    }

    /// `true` if the key has no bytes.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for KeyMaterial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(REDACTED)
    }
}

/// Supplies unwrapped keys to a worker for the partition it leased.
///
/// Part of the v0 trait contracts (ADR 0011). The P1 implementation unwraps envelope-encrypted
/// secrets from the metadata DB with the KEK from `UNBAK_KEK_FILE`; Vault and cloud KMS providers
/// follow in P4 behind the same trait.
#[async_trait]
pub trait KeyProvider: Send + Sync {
    /// Provider name, for example `metadata-db`.
    fn kind(&self) -> &'static str;

    /// The unwrapped key `id`.
    ///
    /// # Errors
    /// [`crate::Error::NotFound`] for an unknown key, [`crate::Error::Transient`] if the store is
    /// unreachable. Errors must name the key id, never include key bytes.
    async fn key(&self, id: &KeyId) -> Result<KeyMaterial>;
}
