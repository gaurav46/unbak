//! [`EnvelopeKeyProvider`] implementing [`unbak_core::KeyProvider`].

use std::collections::BTreeMap;
use std::fmt;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use unbak_core::{KeyProvider, SecretBytes};

use crate::envelope::{EnvelopeCipher, WrappedSecret};
use crate::error::{KeyError, Result};
use crate::kek::KekProvider;

/// In-memory repository of [`WrappedSecret`] envelopes implementing [`unbak_core::KeyProvider`].
///
/// Only encrypted envelopes are retained inside the provider. Plaintext key bytes are unwrapped
/// on demand into [`SecretBytes`] and automatically zeroized when the caller drops the buffer.
pub struct EnvelopeKeyProvider {
    cipher: EnvelopeCipher,
    secrets: RwLock<BTreeMap<String, WrappedSecret>>,
}

impl fmt::Debug for EnvelopeKeyProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let count = self.secrets.read().map_or(0, |guard| guard.len());
        f.debug_struct("EnvelopeKeyProvider")
            .field("wrapped_secret_count", &count)
            .finish_non_exhaustive()
    }
}

impl EnvelopeKeyProvider {
    /// Create an empty [`EnvelopeKeyProvider`] backed by `kek_provider`.
    #[must_use]
    pub fn new(kek_provider: Arc<dyn KekProvider>) -> Self {
        Self {
            cipher: EnvelopeCipher::new(kek_provider),
            secrets: RwLock::new(BTreeMap::new()),
        }
    }

    /// Borrow the underlying [`EnvelopeCipher`].
    #[must_use]
    pub fn cipher(&self) -> &EnvelopeCipher {
        &self.cipher
    }

    /// Insert an already-wrapped secret (for example loaded from the metadata DB).
    ///
    /// # Errors
    /// Returns [`KeyError::LockPoisoned`] if the internal lock is poisoned.
    pub fn insert_wrapped(&self, wrapped: WrappedSecret) -> Result<()> {
        let mut guard = self.secrets.write().map_err(|_| KeyError::LockPoisoned)?;
        guard.insert(wrapped.secret_id.clone(), wrapped);
        Ok(())
    }

    /// Envelope-encrypt `plaintext` and store the resulting [`WrappedSecret`].
    ///
    /// # Errors
    /// Returns [`KeyError`] if wrapping or lock acquisition fails.
    pub async fn wrap_and_store(
        &self,
        secret_id: impl Into<String>,
        purpose: impl Into<String>,
        plaintext: &[u8],
    ) -> Result<WrappedSecret> {
        let wrapped = self
            .cipher
            .wrap_secret(secret_id, purpose, plaintext)
            .await?;
        self.insert_wrapped(wrapped.clone())?;
        Ok(wrapped)
    }

    /// Generate a fresh 256-bit key from the OS CSPRNG, envelope-encrypt it, and store it.
    ///
    /// # Errors
    /// Returns [`KeyError`] if key generation, wrapping, or lock acquisition fails.
    pub async fn generate_and_store(
        &self,
        secret_id: impl Into<String>,
        purpose: impl Into<String>,
    ) -> Result<WrappedSecret> {
        let wrapped = self
            .cipher
            .generate_and_wrap_key(secret_id, purpose)
            .await?;
        self.insert_wrapped(wrapped.clone())?;
        Ok(wrapped)
    }

    /// Retrieve a clone of the stored encrypted [`WrappedSecret`] envelope (never plaintext).
    ///
    /// # Errors
    /// Returns [`KeyError::SecretNotFound`] or [`KeyError::LockPoisoned`].
    pub fn get_wrapped(&self, secret_id: &str) -> Result<WrappedSecret> {
        let guard = self.secrets.read().map_err(|_| KeyError::LockPoisoned)?;
        guard
            .get(secret_id)
            .cloned()
            .ok_or_else(|| KeyError::SecretNotFound {
                secret_id: secret_id.to_owned(),
            })
    }

    /// Re-wrap every stored DEK under the currently active KEK (or `target_kek_id` if provided)
    /// without decrypting or modifying any secret ciphertext.
    ///
    /// Returns the number of envelopes rotated.
    ///
    /// # Errors
    /// Returns [`KeyError`] if any DEK fails to unwrap/rewrap or if the lock is poisoned.
    pub async fn rotate_all(&self, target_kek_id: Option<&str>) -> Result<usize> {
        let snapshot: Vec<WrappedSecret> = {
            let guard = self.secrets.read().map_err(|_| KeyError::LockPoisoned)?;
            guard.values().cloned().collect()
        };

        let mut rotated = Vec::with_capacity(snapshot.len());
        for env in &snapshot {
            rotated.push(self.cipher.rewrap_dek(env, target_kek_id).await?);
        }

        let count = rotated.len();
        let mut guard = self.secrets.write().map_err(|_| KeyError::LockPoisoned)?;
        for env in rotated {
            guard.insert(env.secret_id.clone(), env);
        }
        Ok(count)
    }
}

#[async_trait]
impl KeyProvider for EnvelopeKeyProvider {
    async fn get_key(&self, key_id: &str) -> unbak_core::Result<SecretBytes> {
        let wrapped = self.get_wrapped(key_id).map_err(unbak_core::Error::from)?;
        self.cipher
            .unwrap_secret(&wrapped)
            .await
            .map_err(unbak_core::Error::from)
    }
}
