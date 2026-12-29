//! Envelope-encrypted key store (AES-256-GCM DEK/KEK) and post-quantum primitives for unbak
//! (ADR 0008).
//!
//! Enable the `test-support` Cargo feature for the in-memory `EnvelopeKeyProvider`
//! ([`unbak_core::KeyProvider`] implementation), batched `EnvelopeCipher::rewrap_deks`,
//! and PQC sealing helpers (`encapsulate_seal`, `encapsulate_seal_deterministic`) used by
//! workspace tests and benchmarks.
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
pub mod external;
pub mod kek;
pub mod pqc;
#[cfg(feature = "test-support")]
pub mod provider;

pub use envelope::{
    DEK_LEN, ENVELOPE_ALGORITHM_AES_256_GCM, ENVELOPE_VERSION_V1, EnvelopeCipher, NONCE_LEN,
    UnwrapBatch, WrapBatch, WrappedSecret,
};
pub use error::{KeyError, Result};
pub use external::{
    AwsSecretsManagerConfig, AwsSecretsManagerStore, AzureKeyVaultConfig, AzureKeyVaultStore,
    ExternalBackendHealth, ExternalSecretStore, ExternalSecretStoreRegistry,
    ExternalSecretStoresConfig, GcpSecretManagerConfig, GcpSecretManagerStore, HashiCorpVaultAuth,
    HashiCorpVaultConfig, HashiCorpVaultStore, MAX_EXTERNAL_REF_LEN, SecretStorageBackend,
    validate_external_ref_syntax,
};
pub use kek::{
    DEFAULT_KEK_ID, FileKekProvider, KEK_LEN, KekMaterial, KekProvider, MAX_KEK_FILE_BYTES,
    UNBAK_KEK_FILE_ENV,
};
pub use pqc::{
    ML_DSA_65_SIG_LEN, ML_DSA_65_VK_LEN, ML_KEM_768_CT_LEN, ML_KEM_768_EK_LEN, MlDsa65Keypair,
    MlDsa65VerifyingKey, MlKem768Keypair, PQC_AUDIT_SIG_CONTEXT, PQC_CREDENTIAL_ENVELOPE_ALGORITHM,
    PQC_CREDENTIAL_INFO_PREFIX, PQC_HYBRID_KEK_INFO_PREFIX, PQC_KEM_ALGORITHM, PQC_SIG_ALGORITHM,
    PQC_TOKEN_SIG_CONTEXT, PqcEncryptedEnvelope, decapsulate_open, derive_hybrid_kek,
};
#[cfg(any(test, feature = "test-support"))]
pub use pqc::{encapsulate_seal, encapsulate_seal_deterministic};
#[cfg(feature = "test-support")]
pub use provider::EnvelopeKeyProvider;
