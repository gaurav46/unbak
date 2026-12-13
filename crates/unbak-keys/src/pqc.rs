//! NIST Post-Quantum Cryptography primitives: FIPS 203 (`ML-KEM-768`) key encapsulation,
//! hybrid `ML-KEM-768 + HKDF-SHA256 + AES-256-GCM` authenticated credential transport, and
//! FIPS 204 (`ML-DSA-65`) detached digital signatures.
//!
//! All implementations are 100% safe Rust (`#![forbid(unsafe_code)]`) backed by `RustCrypto`
//! (`ml-kem`, `ml-dsa`, `hkdf`, `aes-gcm`, `sha2`) with automatic zeroization of secret material
//! and byte-for-byte wire compatibility with `@noble/post-quantum` in the React UI.

use std::fmt;

use aes_gcm::aead::{Aead, KeyInit as AeadKeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hkdf::Hkdf;
use ml_dsa::{
    EncodedSignature, EncodedVerifyingKey, Keypair as _, MlDsa65, Signature, SigningKey,
    VerifyingKey,
};
use ml_kem::{
    B32, Ciphertext, Decapsulate, DecapsulationKey, EncapsulationKey, KeyExport, MlKem768,
    Seed as KemSeed, TryKeyInit,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use unbak_core::SecretBytes;
use zeroize::Zeroizing;

use crate::envelope::{DEK_LEN, NONCE_LEN};
use crate::error::{KeyError, Result};

/// NIST FIPS 203 ML-KEM-768 algorithm identifier.
pub const PQC_KEM_ALGORITHM: &str = "ML-KEM-768";

/// Hybrid ML-KEM-768 + AES-256-GCM authenticated envelope algorithm identifier.
pub const PQC_CREDENTIAL_ENVELOPE_ALGORITHM: &str = "ML-KEM-768+AES-256-GCM";

/// NIST FIPS 204 ML-DSA-65 digital signature algorithm identifier.
pub const PQC_SIG_ALGORITHM: &str = "ML-DSA-65";

/// HKDF-SHA256 `info` prefix binding ML-KEM-768 shared secrets to credential transport.
pub const PQC_CREDENTIAL_INFO_PREFIX: &[u8] = b"unbak:pqc-cred:ml-kem-768:v1\0";

/// HKDF-SHA256 `info` prefix binding hybrid KEK wrapping in `EnvelopeCipher` v2.
pub const PQC_HYBRID_KEK_INFO_PREFIX: &[u8] = b"unbak:pqc-hybrid-kek:ml-kem-768:v2\0";

/// FIPS 204 signing context string for control-plane audit log entries.
pub const PQC_AUDIT_SIG_CONTEXT: &[u8] = b"unbak:pqc-audit:ml-dsa-65:v1";

/// FIPS 204 signing context string for signed bearer session tokens.
pub const PQC_TOKEN_SIG_CONTEXT: &[u8] = b"unbak:pqc-token:ml-dsa-65:v1";

/// Byte length of an ML-KEM-768 encapsulation (public) key.
pub const ML_KEM_768_EK_LEN: usize = 1184;

/// Byte length of an ML-KEM-768 ciphertext.
pub const ML_KEM_768_CT_LEN: usize = 1088;

/// Byte length of an ML-DSA-65 verifying (public) key.
pub const ML_DSA_65_VK_LEN: usize = 1952;

/// Byte length of an ML-DSA-65 signature.
pub const ML_DSA_65_SIG_LEN: usize = 3309;

/// Post-quantum encrypted payload produced by [`encapsulate_seal`] or the browser UI's
/// `@noble/post-quantum` `ml_kem768` + `WebCrypto` AES-256-GCM helper.
///
/// Custom [`fmt::Debug`] never logs plaintext and only records structural sizes.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PqcEncryptedEnvelope {
    /// Identifier of the server's ML-KEM-768 keypair that can decapsulate this payload.
    pub key_id: String,
    /// Algorithm identifier (always [`PQC_CREDENTIAL_ENVELOPE_ALGORITHM`]).
    pub algorithm: String,
    /// Standard base64-encoded 1,088-byte ML-KEM-768 ciphertext.
    pub kem_ciphertext_b64: String,
    /// Standard base64-encoded 12-byte AES-256-GCM nonce.
    pub nonce_b64: String,
    /// Standard base64-encoded AES-256-GCM ciphertext + 16-byte authentication tag.
    pub ciphertext_b64: String,
    /// Optional single-use server challenge token bound into the envelope AAD.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub challenge: Option<String>,
}

impl fmt::Debug for PqcEncryptedEnvelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PqcEncryptedEnvelope")
            .field("key_id", &self.key_id)
            .field("algorithm", &self.algorithm)
            .field("kem_ciphertext_b64_len", &self.kem_ciphertext_b64.len())
            .field("nonce_b64_len", &self.nonce_b64.len())
            .field("ciphertext_b64_len", &self.ciphertext_b64.len())
            .field("has_challenge", &self.challenge.is_some())
            .finish_non_exhaustive()
    }
}

/// Server-held NIST FIPS 203 `ML-KEM-768` keypair (decapsulation key is zeroized on drop).
pub struct MlKem768Keypair {
    key_id: String,
    decapsulation_key: DecapsulationKey<MlKem768>,
    encapsulation_key_bytes: Vec<u8>,
    fingerprint_sha256: String,
}

impl fmt::Debug for MlKem768Keypair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MlKem768Keypair")
            .field("key_id", &self.key_id)
            .field("algorithm", &PQC_KEM_ALGORITHM)
            .field("fingerprint_sha256", &self.fingerprint_sha256)
            .finish_non_exhaustive()
    }
}

impl MlKem768Keypair {
    /// Generate a fresh random `ML-KEM-768` keypair using the OS CSPRNG.
    ///
    /// # Errors
    /// Returns [`KeyError::RngFailed`] if the OS CSPRNG fails.
    pub fn generate(key_id: impl Into<String>) -> Result<Self> {
        let mut seed = Zeroizing::new([0_u8; 64]);
        getrandom::fill(&mut *seed).map_err(|_| KeyError::RngFailed)?;
        Ok(Self::from_seed(key_id, &seed))
    }

    /// Deterministically derive an `ML-KEM-768` keypair from a 64-byte FIPS 203 `(d || z)` seed.
    #[must_use]
    pub fn from_seed(key_id: impl Into<String>, seed_bytes: &[u8; 64]) -> Self {
        let seed = KemSeed::from(*seed_bytes);
        let dk = DecapsulationKey::<MlKem768>::from(seed);
        let ek_bytes = dk.encapsulation_key().to_bytes().to_vec();
        let fingerprint_sha256 = sha256_hex(&ek_bytes);
        Self {
            key_id: key_id.into(),
            decapsulation_key: dk,
            encapsulation_key_bytes: ek_bytes,
            fingerprint_sha256,
        }
    }

    /// Logical key identifier.
    #[must_use]
    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    /// Raw 1,184-byte ML-KEM-768 encapsulation (public) key.
    #[must_use]
    pub fn encapsulation_key_bytes(&self) -> &[u8] {
        &self.encapsulation_key_bytes
    }

    /// Standard base64-encoded ML-KEM-768 encapsulation (public) key.
    #[must_use]
    pub fn encapsulation_key_b64(&self) -> String {
        STANDARD.encode(&self.encapsulation_key_bytes)
    }

    /// Hex-encoded SHA-256 fingerprint of the public encapsulation key.
    #[must_use]
    pub fn fingerprint_sha256(&self) -> &str {
        &self.fingerprint_sha256
    }

    /// Encapsulate a fresh 32-byte shared secret against this keypair's public key.
    ///
    /// # Errors
    /// Returns [`KeyError::RngFailed`] if the OS CSPRNG fails.
    pub fn encapsulate_raw(&self) -> Result<(Vec<u8>, Zeroizing<[u8; 32]>)> {
        let mut m = Zeroizing::new([0_u8; 32]);
        getrandom::fill(&mut *m).map_err(|_| KeyError::RngFailed)?;
        let (ct, ss) = self
            .decapsulation_key
            .encapsulation_key()
            .encapsulate_deterministic(&B32::from(*m));
        let mut out_ss = Zeroizing::new([0_u8; 32]);
        out_ss.copy_from_slice(ss.as_slice());
        Ok((ct.to_vec(), out_ss))
    }

    /// Decapsulate a 1,088-byte ML-KEM-768 ciphertext into a zeroizing 32-byte shared secret.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if `kem_ciphertext` has an invalid byte length.
    pub fn decapsulate_raw(&self, kem_ciphertext: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
        let ct_arr: [u8; ML_KEM_768_CT_LEN] =
            kem_ciphertext.try_into().map_err(|_| KeyError::PqcCrypto {
                stage: "ml-kem-decap",
                reason: format!(
                    "expected {ML_KEM_768_CT_LEN}-byte ML-KEM-768 ciphertext, got {} bytes",
                    kem_ciphertext.len()
                ),
            })?;
        let ct = Ciphertext::<MlKem768>::from(ct_arr);
        let ss = self.decapsulation_key.decapsulate(&ct);
        let mut out = Zeroizing::new([0_u8; 32]);
        out.copy_from_slice(ss.as_slice());
        Ok(out)
    }
}

/// Seal `plaintext` for the holder of `encapsulation_key_bytes` using FIPS 203 `ML-KEM-768` +
/// `HKDF-SHA256` + `AES-256-GCM`, binding `aad` into both HKDF `info` and AES-GCM AAD.
///
/// # Errors
/// Returns [`KeyError`] if the public key is malformed, OS RNG fails, or encryption fails.
pub fn encapsulate_seal(
    encapsulation_key_bytes: &[u8],
    key_id: impl Into<String>,
    aad: &[u8],
    plaintext: &[u8],
) -> Result<PqcEncryptedEnvelope> {
    let mut m = Zeroizing::new([0_u8; 32]);
    let mut nonce = [0_u8; NONCE_LEN];
    getrandom::fill(&mut *m).map_err(|_| KeyError::RngFailed)?;
    getrandom::fill(&mut nonce).map_err(|_| KeyError::RngFailed)?;
    encapsulate_seal_deterministic(encapsulation_key_bytes, key_id, aad, plaintext, &m, nonce)
}

/// Deterministic variant of [`encapsulate_seal`] accepting explicit ML-KEM randomness `m` and
/// AES-256-GCM `nonce` for reproducible cross-language test vectors.
///
/// # Errors
/// Returns [`KeyError`] if `encapsulation_key_bytes` fails FIPS 203 validation or encryption fails.
pub fn encapsulate_seal_deterministic(
    encapsulation_key_bytes: &[u8],
    key_id: impl Into<String>,
    aad: &[u8],
    plaintext: &[u8],
    m: &[u8; 32],
    nonce: [u8; NONCE_LEN],
) -> Result<PqcEncryptedEnvelope> {
    let ek = EncapsulationKey::<MlKem768>::new_from_slice(encapsulation_key_bytes).map_err(
        |_| KeyError::PqcCrypto {
            stage: "ml-kem-encap",
            reason: format!(
                "invalid ML-KEM-768 encapsulation key (expected {ML_KEM_768_EK_LEN} valid bytes)"
            ),
        },
    )?;
    let (ct, ss) = ek.encapsulate_deterministic(&B32::from(*m));
    let mut shared = Zeroizing::new([0_u8; 32]);
    shared.copy_from_slice(ss.as_slice());

    let aead_key = derive_credential_aead_key(&shared, ct.as_slice(), aad)?;
    let cipher = Aes256Gcm::new_from_slice(&aead_key[..]).map_err(|_| KeyError::PqcCrypto {
        stage: "ml-kem-encap",
        reason: "invalid derived AES-256-GCM key".to_owned(),
    })?;
    let ciphertext = cipher
        .encrypt(
            &Nonce::from(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| KeyError::PqcCrypto {
            stage: "ml-kem-encap",
            reason: "AES-256-GCM encryption failed".to_owned(),
        })?;

    Ok(PqcEncryptedEnvelope {
        key_id: key_id.into(),
        algorithm: PQC_CREDENTIAL_ENVELOPE_ALGORITHM.to_owned(),
        kem_ciphertext_b64: STANDARD.encode(ct.as_slice()),
        nonce_b64: STANDARD.encode(nonce),
        ciphertext_b64: STANDARD.encode(ciphertext),
        challenge: None,
    })
}

/// Decapsulate and authenticate `envelope` using `keypair` and `aad`, returning plaintext bytes
/// inside a zeroizing [`SecretBytes`] buffer.
///
/// # Errors
/// Returns [`KeyError::PqcCrypto`] on algorithm/key mismatch, malformed base64/lengths, or
/// AES-256-GCM authentication failure.
pub fn decapsulate_open(
    keypair: &MlKem768Keypair,
    aad: &[u8],
    envelope: &PqcEncryptedEnvelope,
) -> Result<SecretBytes> {
    if envelope.algorithm != PQC_CREDENTIAL_ENVELOPE_ALGORITHM {
        return Err(KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            reason: format!(
                "unsupported PQC envelope algorithm `{}`",
                envelope.algorithm
            ),
        });
    }
    if envelope.key_id != keypair.key_id() {
        return Err(KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            reason: format!(
                "PQC key_id mismatch: envelope targets `{}`, active key is `{}`",
                envelope.key_id,
                keypair.key_id()
            ),
        });
    }

    let kem_ct =
        STANDARD
            .decode(&envelope.kem_ciphertext_b64)
            .map_err(|_| KeyError::PqcCrypto {
                stage: "ml-kem-decap",
                reason: "malformed base64 in kem_ciphertext_b64".to_owned(),
            })?;
    let nonce_vec = STANDARD
        .decode(&envelope.nonce_b64)
        .map_err(|_| KeyError::PqcCrypto {
            stage: "ml-kem-decap",
            reason: "malformed base64 in nonce_b64".to_owned(),
        })?;
    let nonce_arr: [u8; NONCE_LEN] =
        nonce_vec
            .try_into()
            .map_err(|v: Vec<u8>| KeyError::InvalidNonceLength {
                context: "pqc-credential-open",
                expected: NONCE_LEN,
                actual: v.len(),
            })?;
    let ciphertext =
        STANDARD
            .decode(&envelope.ciphertext_b64)
            .map_err(|_| KeyError::PqcCrypto {
                stage: "ml-kem-decap",
                reason: "malformed base64 in ciphertext_b64".to_owned(),
            })?;

    let shared = keypair.decapsulate_raw(&kem_ct)?;
    let aead_key = derive_credential_aead_key(&shared, &kem_ct, aad)?;
    let cipher = Aes256Gcm::new_from_slice(&aead_key[..]).map_err(|_| KeyError::PqcCrypto {
        stage: "ml-kem-decap",
        reason: "invalid derived AES-256-GCM key".to_owned(),
    })?;
    let mut plaintext = Zeroizing::new(
        cipher
            .decrypt(
                &Nonce::from(nonce_arr),
                Payload {
                    msg: &ciphertext,
                    aad,
                },
            )
            .map_err(|_| KeyError::PqcCrypto {
                stage: "ml-kem-decap",
                reason: "AES-256-GCM authentication failed".to_owned(),
            })?,
    );
    Ok(SecretBytes::new(std::mem::take(&mut *plaintext)))
}

/// Derive a 32-byte AES-256-GCM key from an ML-KEM-768 shared secret via `HKDF-SHA256`.
///
/// Uses `salt = SHA-256(kem_ciphertext)` and `info = PQC_CREDENTIAL_INFO_PREFIX || aad` so both
/// Rust and `WebCrypto` `HKDF` derive identical 256-bit keys.
fn derive_credential_aead_key(
    shared_secret: &[u8; 32],
    kem_ciphertext: &[u8],
    aad: &[u8],
) -> Result<Zeroizing<[u8; DEK_LEN]>> {
    let salt = Sha256::digest(kem_ciphertext);
    let hk = Hkdf::<Sha256>::new(Some(&salt), shared_secret);
    let mut info = Vec::with_capacity(PQC_CREDENTIAL_INFO_PREFIX.len() + aad.len());
    info.extend_from_slice(PQC_CREDENTIAL_INFO_PREFIX);
    info.extend_from_slice(aad);
    let mut okm = Zeroizing::new([0_u8; DEK_LEN]);
    hk.expand(&info, &mut *okm)
        .map_err(|_| KeyError::PqcCrypto {
            stage: "hkdf",
            reason: "HKDF-SHA256 expansion failed".to_owned(),
        })?;
    Ok(okm)
}

/// Combine a classical 256-bit KEK with an `ML-KEM-768` shared secret via `HKDF-SHA256` to derive
/// a post-quantum hybrid DEK-wrapping key for `EnvelopeCipher` v2 (ADR 0008 + ADR 0012).
///
/// # Errors
/// Returns [`KeyError::PqcCrypto`] if HKDF expansion fails.
pub fn derive_hybrid_kek(
    classical_kek: &[u8],
    kem_shared_secret: &[u8; 32],
    kem_ciphertext: &[u8],
    secret_id: &str,
    kek_id: &str,
    pqc_key_id: &str,
) -> Result<Zeroizing<[u8; DEK_LEN]>> {
    let mut ikm = Zeroizing::new(Vec::with_capacity(
        classical_kek.len() + kem_shared_secret.len(),
    ));
    ikm.extend_from_slice(classical_kek);
    ikm.extend_from_slice(kem_shared_secret);

    let salt = Sha256::digest(kem_ciphertext);
    let hk = Hkdf::<Sha256>::new(Some(&salt), &ikm);

    let mut info = Vec::with_capacity(
        PQC_HYBRID_KEK_INFO_PREFIX.len() + secret_id.len() + kek_id.len() + pqc_key_id.len() + 12,
    );
    info.extend_from_slice(PQC_HYBRID_KEK_INFO_PREFIX);
    push_len_prefixed(&mut info, secret_id.as_bytes());
    push_len_prefixed(&mut info, kek_id.as_bytes());
    push_len_prefixed(&mut info, pqc_key_id.as_bytes());

    let mut okm = Zeroizing::new([0_u8; DEK_LEN]);
    hk.expand(&info, &mut *okm)
        .map_err(|_| KeyError::PqcCrypto {
            stage: "hkdf",
            reason: "hybrid KEK HKDF-SHA256 expansion failed".to_owned(),
        })?;
    Ok(okm)
}

/// Pre-decoded NIST FIPS 204 `ML-DSA-65` verifying (public) key.
///
/// Decoding the 1,952-byte FIPS 204 verifying key once and reusing this handle avoids repeating
/// polynomial unpacking on every signature verification.
#[derive(Clone)]
pub struct MlDsa65VerifyingKey {
    verifying_key: VerifyingKey<MlDsa65>,
}

impl fmt::Debug for MlDsa65VerifyingKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MlDsa65VerifyingKey")
            .field("algorithm", &PQC_SIG_ALGORITHM)
            .finish_non_exhaustive()
    }
}

impl AsRef<Self> for MlDsa65VerifyingKey {
    fn as_ref(&self) -> &Self {
        self
    }
}

impl MlDsa65VerifyingKey {
    /// Decode a 1,952-byte FIPS 204 `ML-DSA-65` verifying key once for repeated verification.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if `verifying_key_bytes` is not 1,952 bytes long.
    pub fn from_bytes(verifying_key_bytes: &[u8]) -> Result<Self> {
        let vk_arr: [u8; ML_DSA_65_VK_LEN] =
            verifying_key_bytes
                .try_into()
                .map_err(|_| KeyError::PqcCrypto {
                    stage: "ml-dsa-verify",
                    reason: format!(
                        "expected {ML_DSA_65_VK_LEN}-byte ML-DSA-65 verifying key, got {} bytes",
                        verifying_key_bytes.len()
                    ),
                })?;
        let verifying_key =
            VerifyingKey::<MlDsa65>::decode(&EncodedVerifyingKey::<MlDsa65>::from(vk_arr));
        Ok(Self { verifying_key })
    }

    /// Decode a standard base64-encoded FIPS 204 `ML-DSA-65` verifying key.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if base64 decoding fails or the key length is invalid.
    pub fn from_b64(verifying_key_b64: &str) -> Result<Self> {
        let vk_bytes = STANDARD
            .decode(verifying_key_b64)
            .map_err(|_| KeyError::PqcCrypto {
                stage: "ml-dsa-verify",
                reason: "malformed base64 in ML-DSA-65 verifying key".to_owned(),
            })?;
        Self::from_bytes(&vk_bytes)
    }

    /// Verify a raw 3,309-byte FIPS 204 `ML-DSA-65` signature without re-decoding the public key.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if the signature is malformed or fails verification.
    pub fn verify_raw(&self, context: &[u8], message: &[u8], signature_bytes: &[u8]) -> Result<()> {
        let sig_arr: [u8; ML_DSA_65_SIG_LEN] =
            signature_bytes
                .try_into()
                .map_err(|_| KeyError::PqcCrypto {
                    stage: "ml-dsa-verify",
                    reason: format!(
                        "expected {ML_DSA_65_SIG_LEN}-byte ML-DSA-65 signature, got {} bytes",
                        signature_bytes.len()
                    ),
                })?;
        let sig = Signature::<MlDsa65>::decode(&EncodedSignature::<MlDsa65>::from(sig_arr))
            .ok_or_else(|| KeyError::PqcCrypto {
                stage: "ml-dsa-verify",
                reason: "ML-DSA-65 signature failed structural decoding".to_owned(),
            })?;

        if self
            .verifying_key
            .verify_with_context(message, context, &sig)
        {
            Ok(())
        } else {
            Err(KeyError::PqcCrypto {
                stage: "ml-dsa-verify",
                reason: "ML-DSA-65 signature verification failed".to_owned(),
            })
        }
    }

    /// Verify a standard base64-encoded FIPS 204 `ML-DSA-65` signature without re-decoding the
    /// public key.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if base64 decoding fails or the signature is invalid.
    pub fn verify_b64(&self, context: &[u8], message: &[u8], signature_b64: &str) -> Result<()> {
        let sig_vec = STANDARD
            .decode(signature_b64)
            .map_err(|_| KeyError::PqcCrypto {
                stage: "ml-dsa-verify",
                reason: "malformed base64 in ML-DSA-65 signature".to_owned(),
            })?;
        self.verify_raw(context, message, &sig_vec)
    }
}

/// Server-held NIST FIPS 204 `ML-DSA-65` signing keypair (seed/expanded key zeroized on drop).
pub struct MlDsa65Keypair {
    key_id: String,
    signing_key: SigningKey<MlDsa65>,
    verifying_key: MlDsa65VerifyingKey,
    verifying_key_bytes: Vec<u8>,
    fingerprint_sha256: String,
}

impl fmt::Debug for MlDsa65Keypair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MlDsa65Keypair")
            .field("key_id", &self.key_id)
            .field("algorithm", &PQC_SIG_ALGORITHM)
            .field("fingerprint_sha256", &self.fingerprint_sha256)
            .finish_non_exhaustive()
    }
}

impl MlDsa65Keypair {
    /// Generate a fresh random `ML-DSA-65` signing keypair from the OS CSPRNG.
    ///
    /// # Errors
    /// Returns [`KeyError::RngFailed`] if the OS CSPRNG fails.
    pub fn generate(key_id: impl Into<String>) -> Result<Self> {
        let mut seed = Zeroizing::new([0_u8; 32]);
        getrandom::fill(&mut *seed).map_err(|_| KeyError::RngFailed)?;
        Ok(Self::from_seed(key_id, &seed))
    }

    /// Deterministically derive an `ML-DSA-65` signing keypair from a 32-byte FIPS 204 seed.
    #[must_use]
    pub fn from_seed(key_id: impl Into<String>, seed_bytes: &[u8; 32]) -> Self {
        let seed = ml_dsa::Seed::from(*seed_bytes);
        let sk = SigningKey::<MlDsa65>::from_seed(&seed);
        let vk = sk.verifying_key().clone();
        let vk_bytes = vk.encode().to_vec();
        let fingerprint_sha256 = sha256_hex(&vk_bytes);
        Self {
            key_id: key_id.into(),
            signing_key: sk,
            verifying_key: MlDsa65VerifyingKey { verifying_key: vk },
            verifying_key_bytes: vk_bytes,
            fingerprint_sha256,
        }
    }

    /// Logical key identifier.
    #[must_use]
    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    /// Pre-decoded ML-DSA-65 verifying (public) key handle.
    #[must_use]
    pub fn verifying_key(&self) -> MlDsa65VerifyingKey {
        self.verifying_key.clone()
    }

    /// Raw 1,952-byte ML-DSA-65 verifying (public) key.
    #[must_use]
    pub fn verifying_key_bytes(&self) -> &[u8] {
        &self.verifying_key_bytes
    }

    /// Standard base64-encoded ML-DSA-65 verifying (public) key.
    #[must_use]
    pub fn verifying_key_b64(&self) -> String {
        STANDARD.encode(&self.verifying_key_bytes)
    }

    /// Hex-encoded SHA-256 fingerprint of the public verifying key.
    #[must_use]
    pub fn fingerprint_sha256(&self) -> &str {
        &self.fingerprint_sha256
    }

    /// Sign `message` with FIPS 204 domain `context` (length `<= 255`) using deterministic
    /// ML-DSA-65, returning raw 3,309-byte signature bytes.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if `context` exceeds 255 bytes or signing fails.
    pub fn sign_raw_with_context(&self, context: &[u8], message: &[u8]) -> Result<Vec<u8>> {
        let sig = self
            .signing_key
            .expanded_key()
            .sign_deterministic(message, context)
            .map_err(|_| KeyError::PqcCrypto {
                stage: "ml-dsa-sign",
                reason: "ML-DSA-65 signing failed (context must be <= 255 bytes)".to_owned(),
            })?;
        Ok(sig.encode().as_slice().to_vec())
    }

    /// Sign `message` with FIPS 204 domain `context` (length `<= 255`) using deterministic
    /// ML-DSA-65, returning a standard base64-encoded 3,309-byte signature.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if `context` exceeds 255 bytes or signing fails.
    pub fn sign_with_context(&self, context: &[u8], message: &[u8]) -> Result<String> {
        let sig_bytes = self.sign_raw_with_context(context, message)?;
        Ok(STANDARD.encode(&sig_bytes))
    }

    /// Verify a raw 3,309-byte ML-DSA-65 signature against this keypair's pre-decoded verifying key.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if decoding fails or the signature is invalid.
    pub fn verify_raw_with_context(
        &self,
        context: &[u8],
        message: &[u8],
        signature_bytes: &[u8],
    ) -> Result<()> {
        self.verifying_key
            .verify_raw(context, message, signature_bytes)
    }

    /// Verify a base64-encoded ML-DSA-65 signature against this keypair's pre-decoded verifying key.
    ///
    /// # Errors
    /// Returns [`KeyError::PqcCrypto`] if decoding fails or the signature is invalid.
    pub fn verify_with_context(
        &self,
        context: &[u8],
        message: &[u8],
        signature_b64: &str,
    ) -> Result<()> {
        self.verifying_key
            .verify_b64(context, message, signature_b64)
    }
}

/// Verify a standard base64-encoded FIPS 204 `ML-DSA-65` signature using raw public key bytes.
///
/// # Errors
/// Returns [`KeyError::PqcCrypto`] if the public key or signature is malformed or fails
/// cryptographic verification.
pub fn verify_ml_dsa_65(
    verifying_key_bytes: &[u8],
    context: &[u8],
    message: &[u8],
    signature_b64: &str,
) -> Result<()> {
    MlDsa65VerifyingKey::from_bytes(verifying_key_bytes)?.verify_b64(
        context,
        message,
        signature_b64,
    )
}

/// Verify a base64-encoded FIPS 204 `ML-DSA-65` signature using a base64-encoded public key.
///
/// # Errors
/// Returns [`KeyError::PqcCrypto`] if base64 decoding fails or signature verification fails.
pub fn verify_ml_dsa_65_b64(
    verifying_key_b64: &str,
    context: &[u8],
    message: &[u8],
    signature_b64: &str,
) -> Result<()> {
    MlDsa65VerifyingKey::from_b64(verifying_key_b64)?.verify_b64(context, message, signature_b64)
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn push_len_prefixed(out: &mut Vec<u8>, bytes: &[u8]) {
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(bytes);
}
