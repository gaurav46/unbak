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
//! - Hardened worker deployments apply process-level memory locking (`mlockall`) and disable core
//!   dumps at worker startup while keeping this crate 100% safe Rust.

#![forbid(unsafe_code)]
#![warn(clippy::pedantic)]

pub mod envelope;
pub mod error;
pub mod kek;
pub mod provider;

pub use envelope::{
    DEK_LEN, ENVELOPE_ALGORITHM_AES_256_GCM, ENVELOPE_VERSION_V1, EnvelopeCipher, NONCE_LEN,
    WrappedSecret,
};
pub use error::{KeyError, Result};
pub use kek::{
    DEFAULT_KEK_ID, FileKekProvider, KEK_LEN, KekMaterial, KekProvider, MAX_KEK_FILE_BYTES,
    UNBAK_KEK_FILE_ENV,
};
pub use provider::EnvelopeKeyProvider;
