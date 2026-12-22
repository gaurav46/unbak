//! Envelope-encrypted key store (AES-256-GCM DEK/KEK) and [`unbak_core::KeyProvider`]
//! implementation for unbak (ADR 0008).
//!
//! # Security design
//!
//! - `#![forbid(unsafe_code)]`: all key buffers use [`unbak_core::SecretBytes`]
//!   (`Zeroizing<Box<[u8]>>`) so unwrapped key bytes never reallocate and are deterministically
//!   zeroized on drop.
//! - Each secret is encrypted under a fresh random 256-bit DEK with `(secret_id, purpose)` AAD.
//! - Each DEK is wrapped under the active 256-bit KEK with `(secret_id, kek_id, "dek-wrap")` AAD.
//! - Rotating the KEK re-wraps only DEKs via [`EnvelopeCipher::rewrap_dek`], never touching
//!   ciphertext.
//! - Because the workspace (including `unbak-worker`) enforces `#![forbid(unsafe_code)]` and runs
//!   no `mlockall` or `setrlimit` startup hook, operators handle swap-off and core-dump limits at
//!   the container or OS level.

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod envelope;
pub mod error;
pub mod kek;
pub mod pqc;
pub mod provider;

pub use envelope::{
    DEK_LEN, ENVELOPE_ALGORITHM_AES_256_GCM, ENVELOPE_ALGORITHM_ML_KEM_768_AES_256_GCM,
    ENVELOPE_VERSION_V1, ENVELOPE_VERSION_V2, EnvelopeCipher, NONCE_LEN, WrappedSecret,
};
pub use error::{KeyError, Result};
pub use kek::{
    DEFAULT_KEK_ID, FileKekProvider, KEK_LEN, KekMaterial, KekProvider, MAX_KEK_FILE_BYTES,
    UNBAK_KEK_FILE_ENV,
};
pub use pqc::{
    ML_DSA_65_SIG_LEN, ML_DSA_65_VK_LEN, ML_KEM_768_CT_LEN, ML_KEM_768_EK_LEN, MlDsa65Keypair,
    MlDsa65VerifyingKey, MlKem768Keypair, PQC_AUDIT_SIG_CONTEXT, PQC_CREDENTIAL_ENVELOPE_ALGORITHM,
    PQC_CREDENTIAL_INFO_PREFIX, PQC_HYBRID_KEK_INFO_PREFIX, PQC_KEM_ALGORITHM, PQC_SIG_ALGORITHM,
    PQC_TOKEN_SIG_CONTEXT, PqcEncryptedEnvelope, decapsulate_open, derive_hybrid_kek,
    encapsulate_seal, encapsulate_seal_deterministic, verify_ml_dsa_65, verify_ml_dsa_65_b64,
};
pub use provider::EnvelopeKeyProvider;
