//! AES-256-GCM envelope encryption, decryption, and KEK rotation (ADR 0008).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD;
use futures::future::try_join;
use futures::stream::{self, StreamExt as _, TryStreamExt as _};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use unbak_core::SecretBytes;
use zeroize::Zeroizing;

use crate::error::{KeyError, Result};
use crate::kek::{KEK_LEN, KekMaterial, KekProvider};
use crate::pqc::{MlKem768Keypair, PQC_CREDENTIAL_ENVELOPE_ALGORITHM, derive_hybrid_kek};

/// Algorithm tag stored on v1 classical AES-256-GCM [`WrappedSecret`] envelopes.
pub const ENVELOPE_ALGORITHM_AES_256_GCM: &str = "AES-256-GCM";

/// Algorithm tag stored on v2 post-quantum hybrid [`WrappedSecret`] envelopes
/// (`ML-KEM-768 + HKDF-SHA256 + AES-256-GCM`).
pub const ENVELOPE_ALGORITHM_ML_KEM_768_AES_256_GCM: &str = PQC_CREDENTIAL_ENVELOPE_ALGORITHM;

/// Envelope schema version for v1 AES-256-GCM wrapped secrets.
pub const ENVELOPE_VERSION_V1: u32 = 1;

/// Envelope schema version for v2 hybrid ML-KEM-768 + AES-256-GCM wrapped secrets.
pub const ENVELOPE_VERSION_V2: u32 = 2;

/// Byte length of each per-secret random data-encryption key (DEK).
pub const DEK_LEN: usize = 32;

/// Byte length of AES-256-GCM nonces (96 bits).
pub const NONCE_LEN: usize = 12;

const DATA_AAD_DOMAIN: &[u8] = b"unbak:secret:v1\0";
const DEK_WRAP_AAD_DOMAIN: &[u8] = b"unbak:dek-wrap:v1\0";
const DEK_WRAP_TAG: &[u8] = b"dek-wrap";
const DEFAULT_KEK_FETCH_CONCURRENCY: usize = 16;

/// Envelope-encrypted secret stored in the metadata database (ADR 0008).
///
/// Contains only AES-256-GCM ciphertexts, optional ML-KEM-768 KEM ciphertexts (v2 hybrid),
/// nonces, and non-sensitive metadata — never plaintext secret bytes or KEK material.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WrappedSecret {
    /// Logical secret identifier (for example `"tok-lowerenv-2026"`).
    pub secret_id: String,
    /// Purpose tag bound into the data AAD (for example `"tokenize"`, `"date-shift"`, `"fake"`).
    pub purpose: String,
    /// Identifier of the KEK that currently wraps `wrapped_dek`.
    pub kek_id: String,
    /// AEAD algorithm identifier ([`ENVELOPE_ALGORITHM_AES_256_GCM`] in v1 or
    /// [`ENVELOPE_ALGORITHM_ML_KEM_768_AES_256_GCM`] in v2).
    pub algorithm: String,
    /// Envelope schema version ([`ENVELOPE_VERSION_V1`] or [`ENVELOPE_VERSION_V2`]).
    pub version: u32,
    /// AES-256-GCM ciphertext of the 32-byte DEK wrapped under `kek_id` (and ML-KEM-768 in v2).
    #[serde(with = "b64_vec")]
    pub wrapped_dek: Vec<u8>,
    /// 96-bit nonce used to wrap the DEK.
    #[serde(with = "b64_nonce")]
    pub dek_nonce: [u8; NONCE_LEN],
    /// AES-256-GCM ciphertext of the secret plaintext encrypted under the DEK.
    #[serde(with = "b64_vec")]
    pub ciphertext: Vec<u8>,
    /// 96-bit nonce used to encrypt the secret plaintext.
    #[serde(with = "b64_nonce")]
    pub data_nonce: [u8; NONCE_LEN],
    /// Optional ML-KEM-768 ciphertext present on v2 hybrid envelopes.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "b64_opt_vec")]
    pub kem_ciphertext: Option<Vec<u8>>,
    /// Optional ML-KEM-768 keypair ID present on v2 hybrid envelopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pqc_key_id: Option<String>,
}

impl fmt::Debug for WrappedSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WrappedSecret")
            .field("secret_id", &self.secret_id)
            .field("purpose", &self.purpose)
            .field("kek_id", &self.kek_id)
            .field("algorithm", &self.algorithm)
            .field("version", &self.version)
            .field("wrapped_dek_len", &self.wrapped_dek.len())
            .field("ciphertext_len", &self.ciphertext.len())
            .field("pqc_key_id", &self.pqc_key_id)
            .finish_non_exhaustive()
    }
}

/// AES-256-GCM envelope cipher backed by a [`KekProvider`].
pub struct EnvelopeCipher {
    kek_provider: Arc<dyn KekProvider>,
}

impl fmt::Debug for EnvelopeCipher {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EnvelopeCipher").finish_non_exhaustive()
    }
}

impl EnvelopeCipher {
    /// Create a new [`EnvelopeCipher`] using `kek_provider`.
    #[must_use]
    pub fn new(kek_provider: Arc<dyn KekProvider>) -> Self {
        Self { kek_provider }
    }

    /// Generate a fresh 256-bit secret key from the OS CSPRNG and immediately envelope-encrypt it.
    ///
    /// # Errors
    /// Returns [`KeyError`] if RNG, KEK lookup, or encryption fails.
    pub async fn generate_and_wrap_key(
        &self,
        secret_id: impl Into<String>,
        purpose: impl Into<String>,
    ) -> Result<WrappedSecret> {
        let mut raw_key = Zeroizing::new([0_u8; DEK_LEN]);
        fill_random(&mut raw_key[..])?;
        self.wrap_secret(secret_id, purpose, &raw_key[..]).await
    }

    /// Envelope-encrypt `plaintext` under a fresh random 256-bit DEK and wrap that DEK under the
    /// active KEK.
    ///
    /// - Data AAD binds `(secret_id, purpose)`.
    /// - DEK-wrap AAD binds `(secret_id, kek_id, "dek-wrap")`.
    ///
    /// # Errors
    /// Returns [`KeyError`] if metadata is invalid, RNG fails, active KEK lookup fails, or
    /// encryption fails.
    pub async fn wrap_secret(
        &self,
        secret_id: impl Into<String>,
        purpose: impl Into<String>,
        plaintext: &[u8],
    ) -> Result<WrappedSecret> {
        let secret_id = secret_id.into();
        let purpose = purpose.into();
        let encrypted = encrypt_plaintext_with_fresh_dek(&secret_id, &purpose, plaintext)?;

        let (kek_id, kek) = self.resolve_target_kek(None).await?;
        let kek_cipher = cipher_from_32_bytes(kek.expose_secret())?;
        let (wrapped_dek, dek_nonce) =
            wrap_dek_with_cipher(&kek_cipher, &secret_id, &kek_id, &encrypted.dek)?;

        Ok(WrappedSecret {
            secret_id,
            purpose,
            kek_id,
            algorithm: ENVELOPE_ALGORITHM_AES_256_GCM.to_owned(),
            version: ENVELOPE_VERSION_V1,
            wrapped_dek,
            dek_nonce,
            ciphertext: encrypted.ciphertext,
            data_nonce: encrypted.data_nonce,
            kem_ciphertext: None,
            pqc_key_id: None,
        })
    }

    /// Envelope-encrypt `plaintext` under a fresh random 256-bit DEK and wrap that DEK under a
    /// post-quantum hybrid key derived from BOTH the active classical 256-bit KEK and a fresh
    /// FIPS 203 `ML-KEM-768` encapsulation against `kem_key` (envelope v2).
    ///
    /// # Errors
    /// Returns [`KeyError`] if metadata is invalid, RNG fails, KEK lookup fails, or encryption
    /// fails.
    pub async fn wrap_secret_pqc(
        &self,
        kem_key: &MlKem768Keypair,
        secret_id: impl Into<String>,
        purpose: impl Into<String>,
        plaintext: &[u8],
    ) -> Result<WrappedSecret> {
        let secret_id = secret_id.into();
        let purpose = purpose.into();
        let encrypted = encrypt_plaintext_with_fresh_dek(&secret_id, &purpose, plaintext)?;

        let (kek_id, kek) = self.resolve_target_kek(None).await?;
        let (kem_ct, kem_ss) = kem_key.encapsulate_raw()?;
        let hybrid_kek = derive_hybrid_kek(
            kek.expose_secret(),
            &kem_ss,
            &kem_ct,
            &secret_id,
            &kek_id,
            kem_key.key_id(),
        )?;

        let kek_cipher = cipher_from_32_bytes(&hybrid_kek[..])?;
        let (wrapped_dek, dek_nonce) =
            wrap_dek_with_cipher(&kek_cipher, &secret_id, &kek_id, &encrypted.dek)?;

        Ok(WrappedSecret {
            secret_id,
            purpose,
            kek_id,
            algorithm: ENVELOPE_ALGORITHM_ML_KEM_768_AES_256_GCM.to_owned(),
            version: ENVELOPE_VERSION_V2,
            wrapped_dek,
            dek_nonce,
            ciphertext: encrypted.ciphertext,
            data_nonce: encrypted.data_nonce,
            kem_ciphertext: Some(kem_ct),
            pqc_key_id: Some(kem_key.key_id().to_owned()),
        })
    }

    /// Unwrap a v1 classical `WrappedSecret` into a redacted, automatically zeroized
    /// [`SecretBytes`] buffer, verifying both AES-256-GCM authentication tags and AAD bindings.
    ///
    /// # Errors
    /// Returns [`KeyError::UnsupportedFormat`], [`KeyError::KekNotFound`], or
    /// [`KeyError::DecryptionFailed`] on any tampering or wrong KEK.
    pub async fn unwrap_secret(&self, wrapped: &WrappedSecret) -> Result<SecretBytes> {
        validate_wrapped_header(wrapped)?;

        let dek = self.unwrap_dek(wrapped).await?;
        decrypt_secret_with_dek(wrapped, &dek)
    }

    /// Unwrap a v2 hybrid `ML-KEM-768 + AES-256-GCM` [`WrappedSecret`] using both the classical
    /// KEK provider and `kem_key`.
    ///
    /// # Errors
    /// Returns [`KeyError`] if the envelope format/version/key ID does not match or authentication
    /// fails.
    pub async fn unwrap_secret_pqc(
        &self,
        kem_key: &MlKem768Keypair,
        wrapped: &WrappedSecret,
    ) -> Result<SecretBytes> {
        validate_wrapped_pqc_header(wrapped, kem_key)?;
        let dek = self.unwrap_dek_pqc(kem_key, wrapped).await?;
        decrypt_secret_with_dek(wrapped, &dek)
    }

    /// Re-wrap the DEK of `wrapped` under `new_kek_id` (or the active KEK when `None`) without
    /// decrypting or modifying `wrapped.ciphertext` or `wrapped.data_nonce` (ADR 0008).
    ///
    /// Fetches the KEK once when source and target KEK IDs match, or fetches both KEKs
    /// concurrently via `try_join` when they differ.
    ///
    /// # Errors
    /// Returns [`KeyError`] if the old DEK cannot be authenticated/unwrapped or if the target KEK
    /// is missing.
    pub async fn rewrap_dek(
        &self,
        wrapped: &WrappedSecret,
        new_kek_id: Option<&str>,
    ) -> Result<WrappedSecret> {
        validate_wrapped_header(wrapped)?;

        let (target_kek_id, source_kek, target_kek_opt) = self
            .fetch_source_and_target_keks(&wrapped.kek_id, new_kek_id)
            .await?;
        let source_cipher = cipher_from_32_bytes(source_kek.expose_secret())?;
        drop(source_kek);

        if let Some(target_kek) = target_kek_opt {
            let target_cipher = cipher_from_32_bytes(target_kek.expose_secret())?;
            drop(target_kek);
            rewrap_v1_with_ciphers(wrapped, &source_cipher, &target_kek_id, &target_cipher)
        } else {
            rewrap_v1_with_ciphers(wrapped, &source_cipher, &target_kek_id, &source_cipher)
        }
    }

    /// Re-wrap a batch of v1 classical [`WrappedSecret`] DEKs under `new_kek_id` (or the active
    /// KEK when `None`) without decrypting or modifying any secret ciphertext or `data_nonce`.
    ///
    /// Resolves the target KEK once, fetches each distinct required KEK with bounded concurrency,
    /// expands each `Aes256Gcm` key schedule once per unique KEK, and re-wraps all DEKs locally.
    /// All KEK material and expanded ciphers remain scoped to this call and are zeroized on drop.
    ///
    /// # Errors
    /// Returns [`KeyError`] if any envelope header is invalid, any KEK lookup fails, or any DEK
    /// fails authentication or re-wrapping.
    pub async fn rewrap_deks(
        &self,
        envelopes: &[WrappedSecret],
        new_kek_id: Option<&str>,
    ) -> Result<Vec<WrappedSecret>> {
        if envelopes.is_empty() {
            return Ok(Vec::new());
        }
        for wrapped in envelopes {
            validate_wrapped_header(wrapped)?;
        }

        let target_kek_id = self.resolve_target_kek_id(new_kek_id).await?;
        let mut unique_kek_ids: BTreeSet<&str> =
            envelopes.iter().map(|env| env.kek_id.as_str()).collect();
        unique_kek_ids.insert(target_kek_id.as_str());

        let keks = self.fetch_keks_bounded(&unique_kek_ids).await?;
        let mut ciphers: BTreeMap<String, Aes256Gcm> = BTreeMap::new();
        for (kek_id, kek) in keks {
            let cipher = cipher_from_32_bytes(kek.expose_secret())?;
            ciphers.insert(kek_id, cipher);
        }

        let target_cipher =
            ciphers
                .get(target_kek_id.as_str())
                .ok_or_else(|| KeyError::KekNotFound {
                    kek_id: target_kek_id.clone(),
                })?;

        let mut rotated = Vec::with_capacity(envelopes.len());
        for wrapped in envelopes {
            let source_cipher =
                ciphers
                    .get(wrapped.kek_id.as_str())
                    .ok_or_else(|| KeyError::KekNotFound {
                        kek_id: wrapped.kek_id.clone(),
                    })?;
            rotated.push(rewrap_v1_with_ciphers(
                wrapped,
                source_cipher,
                &target_kek_id,
                target_cipher,
            )?);
        }
        Ok(rotated)
    }

    /// Re-wrap a v2 hybrid DEK under a rotated classical KEK and/or rotated `ML-KEM-768` keypair
    /// without decrypting or touching `wrapped.ciphertext` or `wrapped.data_nonce`.
    ///
    /// Fetches the classical KEK once when source and target KEK IDs match, or fetches both KEKs
    /// concurrently via `try_join` when they differ.
    ///
    /// # Errors
    /// Returns [`KeyError`] if unwrapping under the old keys or re-wrapping under the new keys fails.
    pub async fn rewrap_dek_pqc(
        &self,
        old_kem_key: &MlKem768Keypair,
        new_kem_key: &MlKem768Keypair,
        wrapped: &WrappedSecret,
        new_kek_id: Option<&str>,
    ) -> Result<WrappedSecret> {
        validate_wrapped_pqc_header(wrapped, old_kem_key)?;

        let (target_kek_id, source_kek, target_kek_opt) = self
            .fetch_source_and_target_keks(&wrapped.kek_id, new_kek_id)
            .await?;
        let target_kek = target_kek_opt.as_ref().unwrap_or(&source_kek);
        rewrap_pqc_with_keks(
            old_kem_key,
            new_kem_key,
            wrapped,
            &source_kek,
            &target_kek_id,
            target_kek,
        )
    }

    /// Re-wrap a batch of v2 hybrid `ML-KEM-768 + AES-256-GCM` [`WrappedSecret`] DEKs under a
    /// rotated classical KEK and/or rotated `ML-KEM-768` keypair without decrypting or modifying
    /// any secret ciphertext or `data_nonce`.
    ///
    /// Resolves the target classical KEK once, fetches each distinct required KEK with bounded
    /// concurrency, and re-wraps all DEKs locally. All KEK material remains scoped to this call
    /// and is zeroized on drop.
    ///
    /// # Errors
    /// Returns [`KeyError`] if any envelope header is invalid, any KEK lookup fails, or any DEK
    /// fails decapsulation, authentication, or re-wrapping.
    pub async fn rewrap_deks_pqc(
        &self,
        old_kem_key: &MlKem768Keypair,
        new_kem_key: &MlKem768Keypair,
        envelopes: &[WrappedSecret],
        new_kek_id: Option<&str>,
    ) -> Result<Vec<WrappedSecret>> {
        if envelopes.is_empty() {
            return Ok(Vec::new());
        }
        for wrapped in envelopes {
            validate_wrapped_pqc_header(wrapped, old_kem_key)?;
        }

        let target_kek_id = self.resolve_target_kek_id(new_kek_id).await?;
        let mut unique_kek_ids: BTreeSet<&str> =
            envelopes.iter().map(|env| env.kek_id.as_str()).collect();
        unique_kek_ids.insert(target_kek_id.as_str());

        let keks = self.fetch_keks_bounded(&unique_kek_ids).await?;
        let target_kek = keks
            .get(target_kek_id.as_str())
            .ok_or_else(|| KeyError::KekNotFound {
                kek_id: target_kek_id.clone(),
            })?;

        let mut rotated = Vec::with_capacity(envelopes.len());
        for wrapped in envelopes {
            let source_kek =
                keks.get(wrapped.kek_id.as_str())
                    .ok_or_else(|| KeyError::KekNotFound {
                        kek_id: wrapped.kek_id.clone(),
                    })?;
            rotated.push(rewrap_pqc_with_keks(
                old_kem_key,
                new_kem_key,
                wrapped,
                source_kek,
                &target_kek_id,
                target_kek,
            )?);
        }
        Ok(rotated)
    }

    async fn resolve_target_kek_id(&self, target_kek_id: Option<&str>) -> Result<String> {
        match target_kek_id {
            Some(id) => Ok(id.to_owned()),
            None => self.kek_provider.active_kek_id().await,
        }
    }

    async fn resolve_target_kek(
        &self,
        target_kek_id: Option<&str>,
    ) -> Result<(String, KekMaterial)> {
        let kek_id = self.resolve_target_kek_id(target_kek_id).await?;
        let kek = self.kek_provider.get_kek(&kek_id).await?;
        Ok((kek_id, kek))
    }

    async fn fetch_source_and_target_keks(
        &self,
        source_kek_id: &str,
        new_kek_id: Option<&str>,
    ) -> Result<(String, KekMaterial, Option<KekMaterial>)> {
        let target_kek_id = self.resolve_target_kek_id(new_kek_id).await?;
        if target_kek_id == source_kek_id {
            let kek = self.kek_provider.get_kek(source_kek_id).await?;
            Ok((target_kek_id, kek, None))
        } else {
            let (source_kek, target_kek) = try_join(
                self.kek_provider.get_kek(source_kek_id),
                self.kek_provider.get_kek(&target_kek_id),
            )
            .await?;
            Ok((target_kek_id, source_kek, Some(target_kek)))
        }
    }

    async fn fetch_keks_bounded(
        &self,
        kek_ids: &BTreeSet<&str>,
    ) -> Result<BTreeMap<String, KekMaterial>> {
        stream::iter(kek_ids.iter().copied())
            .map(|kek_id| async move {
                let kek = self.kek_provider.get_kek(kek_id).await?;
                Ok::<(String, KekMaterial), KeyError>((kek_id.to_owned(), kek))
            })
            .buffer_unordered(DEFAULT_KEK_FETCH_CONCURRENCY)
            .try_collect()
            .await
    }

    async fn unwrap_dek(&self, wrapped: &WrappedSecret) -> Result<Zeroizing<[u8; DEK_LEN]>> {
        let kek = self.kek_provider.get_kek(&wrapped.kek_id).await?;
        let dek_aad = build_dek_wrap_aad(&wrapped.secret_id, &wrapped.kek_id);
        let kek_cipher = cipher_from_32_bytes(kek.expose_secret())?;
        decrypt_dek_with_cipher(&kek_cipher, wrapped, &dek_aad)
    }

    async fn unwrap_dek_pqc(
        &self,
        kem_key: &MlKem768Keypair,
        wrapped: &WrappedSecret,
    ) -> Result<Zeroizing<[u8; DEK_LEN]>> {
        let kek = self.kek_provider.get_kek(&wrapped.kek_id).await?;
        unwrap_dek_pqc_with_kek(kem_key, wrapped, &kek)
    }
}

fn rewrap_v1_with_ciphers(
    wrapped: &WrappedSecret,
    source_cipher: &Aes256Gcm,
    target_kek_id: &str,
    target_cipher: &Aes256Gcm,
) -> Result<WrappedSecret> {
    let dek_aad = build_dek_wrap_aad(&wrapped.secret_id, &wrapped.kek_id);
    let dek = decrypt_dek_with_cipher(source_cipher, wrapped, &dek_aad)?;
    let (new_wrapped_dek, new_dek_nonce) =
        wrap_dek_with_cipher(target_cipher, &wrapped.secret_id, target_kek_id, &dek)?;

    Ok(WrappedSecret {
        secret_id: wrapped.secret_id.clone(),
        purpose: wrapped.purpose.clone(),
        kek_id: target_kek_id.to_owned(),
        algorithm: wrapped.algorithm.clone(),
        version: wrapped.version,
        wrapped_dek: new_wrapped_dek,
        dek_nonce: new_dek_nonce,
        ciphertext: wrapped.ciphertext.clone(),
        data_nonce: wrapped.data_nonce,
        kem_ciphertext: None,
        pqc_key_id: None,
    })
}

fn unwrap_dek_pqc_with_kek(
    kem_key: &MlKem768Keypair,
    wrapped: &WrappedSecret,
    kek: &KekMaterial,
) -> Result<Zeroizing<[u8; DEK_LEN]>> {
    let kem_ct = wrapped
        .kem_ciphertext
        .as_deref()
        .ok_or_else(|| KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            reason: "v2 hybrid envelope missing kem_ciphertext".to_owned(),
        })?;
    let pqc_key_id = wrapped
        .pqc_key_id
        .as_deref()
        .ok_or_else(|| KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            reason: "v2 hybrid envelope missing pqc_key_id".to_owned(),
        })?;
    let kem_ss = kem_key.decapsulate_raw(kem_ct)?;
    let hybrid_kek = derive_hybrid_kek(
        kek.expose_secret(),
        &kem_ss,
        kem_ct,
        &wrapped.secret_id,
        &wrapped.kek_id,
        pqc_key_id,
    )?;
    let dek_aad = build_dek_wrap_aad(&wrapped.secret_id, &wrapped.kek_id);
    let kek_cipher = cipher_from_32_bytes(&hybrid_kek[..])?;
    decrypt_dek_with_cipher(&kek_cipher, wrapped, &dek_aad)
}

fn rewrap_pqc_with_keks(
    old_kem_key: &MlKem768Keypair,
    new_kem_key: &MlKem768Keypair,
    wrapped: &WrappedSecret,
    source_kek: &KekMaterial,
    target_kek_id: &str,
    target_kek: &KekMaterial,
) -> Result<WrappedSecret> {
    let dek = unwrap_dek_pqc_with_kek(old_kem_key, wrapped, source_kek)?;
    let (kem_ct, kem_ss) = new_kem_key.encapsulate_raw()?;
    let hybrid_kek = derive_hybrid_kek(
        target_kek.expose_secret(),
        &kem_ss,
        &kem_ct,
        &wrapped.secret_id,
        target_kek_id,
        new_kem_key.key_id(),
    )?;

    let target_cipher = cipher_from_32_bytes(&hybrid_kek[..])?;
    let (new_wrapped_dek, new_dek_nonce) =
        wrap_dek_with_cipher(&target_cipher, &wrapped.secret_id, target_kek_id, &dek)?;

    Ok(WrappedSecret {
        secret_id: wrapped.secret_id.clone(),
        purpose: wrapped.purpose.clone(),
        kek_id: target_kek_id.to_owned(),
        algorithm: ENVELOPE_ALGORITHM_ML_KEM_768_AES_256_GCM.to_owned(),
        version: ENVELOPE_VERSION_V2,
        wrapped_dek: new_wrapped_dek,
        dek_nonce: new_dek_nonce,
        ciphertext: wrapped.ciphertext.clone(),
        data_nonce: wrapped.data_nonce,
        kem_ciphertext: Some(kem_ct),
        pqc_key_id: Some(new_kem_key.key_id().to_owned()),
    })
}

fn wrap_dek_with_cipher(
    kek_cipher: &Aes256Gcm,
    secret_id: &str,
    kek_id: &str,
    dek: &Zeroizing<[u8; DEK_LEN]>,
) -> Result<(Vec<u8>, [u8; NONCE_LEN])> {
    let mut dek_nonce = [0_u8; NONCE_LEN];
    fill_random(&mut dek_nonce[..])?;

    let dek_aad = build_dek_wrap_aad(secret_id, kek_id);
    let wrapped_dek = kek_cipher
        .encrypt(
            &Nonce::from(dek_nonce),
            Payload {
                msg: &dek[..],
                aad: &dek_aad,
            },
        )
        .map_err(|_| KeyError::EncryptionFailed {
            secret_id: secret_id.to_owned(),
            stage: "dek-wrap",
        })?;

    Ok((wrapped_dek, dek_nonce))
}

fn decrypt_dek_with_cipher(
    kek_cipher: &Aes256Gcm,
    wrapped: &WrappedSecret,
    dek_aad: &[u8],
) -> Result<Zeroizing<[u8; DEK_LEN]>> {
    let raw_dek = Zeroizing::new(
        kek_cipher
            .decrypt(
                &Nonce::from(wrapped.dek_nonce),
                Payload {
                    msg: &wrapped.wrapped_dek,
                    aad: dek_aad,
                },
            )
            .map_err(|_| KeyError::DecryptionFailed {
                secret_id: wrapped.secret_id.clone(),
                stage: "dek-unwrap",
            })?,
    );
    if raw_dek.len() != DEK_LEN {
        return Err(KeyError::DecryptionFailed {
            secret_id: wrapped.secret_id.clone(),
            stage: "dek-unwrap",
        });
    }
    let mut dek = Zeroizing::new([0_u8; DEK_LEN]);
    dek.copy_from_slice(&raw_dek);
    Ok(dek)
}

struct EncryptedSecret {
    dek: Zeroizing<[u8; DEK_LEN]>,
    data_nonce: [u8; NONCE_LEN],
    ciphertext: Vec<u8>,
}

fn encrypt_plaintext_with_fresh_dek(
    secret_id: &str,
    purpose: &str,
    plaintext: &[u8],
) -> Result<EncryptedSecret> {
    validate_metadata(secret_id, purpose)?;

    let mut dek = Zeroizing::new([0_u8; DEK_LEN]);
    let mut data_nonce = [0_u8; NONCE_LEN];
    fill_random(&mut dek[..])?;
    fill_random(&mut data_nonce[..])?;

    let data_aad = build_data_aad(secret_id, purpose);
    let data_cipher = cipher_from_32_bytes(&dek[..])?;
    let ciphertext = data_cipher
        .encrypt(
            &Nonce::from(data_nonce),
            Payload {
                msg: plaintext,
                aad: &data_aad,
            },
        )
        .map_err(|_| KeyError::EncryptionFailed {
            secret_id: secret_id.to_owned(),
            stage: "secret-encrypt",
        })?;

    Ok(EncryptedSecret {
        dek,
        data_nonce,
        ciphertext,
    })
}

fn decrypt_secret_with_dek(
    wrapped: &WrappedSecret,
    dek: &Zeroizing<[u8; DEK_LEN]>,
) -> Result<SecretBytes> {
    let data_aad = build_data_aad(&wrapped.secret_id, &wrapped.purpose);
    let data_cipher = cipher_from_32_bytes(&dek[..])?;
    let mut plaintext = Zeroizing::new(
        data_cipher
            .decrypt(
                &Nonce::from(wrapped.data_nonce),
                Payload {
                    msg: &wrapped.ciphertext,
                    aad: &data_aad,
                },
            )
            .map_err(|_| KeyError::DecryptionFailed {
                secret_id: wrapped.secret_id.clone(),
                stage: "secret-decrypt",
            })?,
    );
    Ok(SecretBytes::new(std::mem::take(&mut *plaintext)))
}

fn validate_metadata(secret_id: &str, purpose: &str) -> Result<()> {
    if secret_id.is_empty() {
        return Err(KeyError::InvalidMetadata {
            reason: "secret_id must be non-empty",
        });
    }
    if purpose.is_empty() {
        return Err(KeyError::InvalidMetadata {
            reason: "purpose must be non-empty",
        });
    }
    Ok(())
}

fn validate_wrapped_header(wrapped: &WrappedSecret) -> Result<()> {
    validate_metadata(&wrapped.secret_id, &wrapped.purpose)?;
    if wrapped.algorithm != ENVELOPE_ALGORITHM_AES_256_GCM || wrapped.version != ENVELOPE_VERSION_V1
    {
        return Err(KeyError::UnsupportedFormat {
            algorithm: wrapped.algorithm.clone(),
            version: wrapped.version,
        });
    }
    Ok(())
}

fn validate_wrapped_pqc_header(wrapped: &WrappedSecret, kem_key: &MlKem768Keypair) -> Result<()> {
    validate_metadata(&wrapped.secret_id, &wrapped.purpose)?;
    if wrapped.algorithm != ENVELOPE_ALGORITHM_ML_KEM_768_AES_256_GCM
        || wrapped.version != ENVELOPE_VERSION_V2
    {
        return Err(KeyError::UnsupportedFormat {
            algorithm: wrapped.algorithm.clone(),
            version: wrapped.version,
        });
    }
    if wrapped.pqc_key_id.as_deref() != Some(kem_key.key_id()) {
        return Err(KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            reason: format!(
                "v2 hybrid envelope targets pqc_key_id `{:?}`, supplied `{}`",
                wrapped.pqc_key_id,
                kem_key.key_id()
            ),
        });
    }
    Ok(())
}

fn cipher_from_32_bytes(key_bytes: &[u8]) -> Result<Aes256Gcm> {
    if key_bytes.len() != KEK_LEN {
        return Err(KeyError::InvalidKekLength {
            kek_id: "<internal>".to_owned(),
            actual: key_bytes.len(),
        });
    }
    Aes256Gcm::new_from_slice(key_bytes).map_err(|_| KeyError::InvalidKekLength {
        kek_id: "<internal>".to_owned(),
        actual: key_bytes.len(),
    })
}

fn fill_random(dest: &mut [u8]) -> Result<()> {
    getrandom::fill(dest).map_err(|_| KeyError::RngFailed)
}

fn push_len_prefixed(out: &mut Vec<u8>, bytes: &[u8]) {
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(bytes);
}

fn build_data_aad(secret_id: &str, purpose: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(DATA_AAD_DOMAIN.len() + 8 + secret_id.len() + purpose.len());
    aad.extend_from_slice(DATA_AAD_DOMAIN);
    push_len_prefixed(&mut aad, secret_id.as_bytes());
    push_len_prefixed(&mut aad, purpose.as_bytes());
    aad
}

fn build_dek_wrap_aad(secret_id: &str, kek_id: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(
        DEK_WRAP_AAD_DOMAIN.len() + 12 + secret_id.len() + kek_id.len() + DEK_WRAP_TAG.len(),
    );
    aad.extend_from_slice(DEK_WRAP_AAD_DOMAIN);
    push_len_prefixed(&mut aad, secret_id.as_bytes());
    push_len_prefixed(&mut aad, kek_id.as_bytes());
    push_len_prefixed(&mut aad, DEK_WRAP_TAG);
    aad
}

mod b64_vec {
    use base64::Engine as _;
    use serde::Deserialize;

    use super::{Deserializer, STANDARD, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let encoded = String::deserialize(deserializer)?;
        STANDARD.decode(encoded).map_err(serde::de::Error::custom)
    }
}

mod b64_opt_vec {
    use base64::Engine as _;
    use serde::Deserialize;

    use super::{Deserializer, STANDARD, Serializer};

    #[expect(clippy::ref_option)]
    pub fn serialize<S: Serializer>(
        bytes: &Option<Vec<u8>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match bytes {
            Some(v) => serializer.serialize_some(&STANDARD.encode(v)),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Vec<u8>>, D::Error> {
        let encoded = Option::<String>::deserialize(deserializer)?;
        encoded
            .map(|s| STANDARD.decode(s).map_err(serde::de::Error::custom))
            .transpose()
    }
}

mod b64_nonce {
    use base64::Engine as _;
    use serde::Deserialize;

    use super::{Deserializer, NONCE_LEN, STANDARD, Serializer};

    pub fn serialize<S: Serializer>(
        bytes: &[u8; NONCE_LEN],
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<[u8; NONCE_LEN], D::Error> {
        let encoded = String::deserialize(deserializer)?;
        let decoded = STANDARD.decode(encoded).map_err(serde::de::Error::custom)?;
        decoded.try_into().map_err(|v: Vec<u8>| {
            serde::de::Error::custom(format!(
                "expected {NONCE_LEN}-byte nonce, got {} bytes",
                v.len()
            ))
        })
    }
}
