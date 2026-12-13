# `unbak-keys`

Envelope-encrypted key/secret management and NIST post-quantum cryptography for unbak ([ADR 0008](../../docs/adr/0008-keys-in-metadata-db.md), [ADR 0012](../../docs/adr/0012-rbac-permissions-and-pqc.md)).

## Purpose

- Provides the [`KekProvider`](src/kek.rs) trait and [`FileKekProvider`](src/kek.rs) for loading
  256-bit key-encryption keys (KEKs) from `UNBAK_KEK_FILE` (with multi-KEK rotation support and
  Unix permission hardening).
- Provides [`EnvelopeCipher`](src/envelope.rs) for v1 (`AES-256-GCM`) and hybrid v2 (`ML-KEM-768+AES-256-GCM`) envelope encryption:
  - Generates a fresh 256-bit DEK per secret from the OS CSPRNG.
  - Encrypts plaintext under the DEK with length-prefixed `(secret_id, purpose)` AAD.
  - Wraps the DEK under the active KEK (v1) or a hybrid `HKDF-SHA256(classical_kek || ml_kem_768_ss)` KEK (v2) with length-prefixed AAD.
  - Supports key rotation via `rewrap_dek` and `rewrap_dek_pqc` without decrypting or modifying secret ciphertext.
- Provides pure-Rust NIST post-quantum primitives in [`pqc.rs`](src/pqc.rs):
  - **NIST FIPS 203 (`ML-KEM-768`)** (`MlKem768Keypair`, `PqcEncryptedEnvelope`, `encapsulate_seal`, `decapsulate_open`) with `HKDF-SHA256 + AES-256-GCM` for quantum-resistant browser-to-server credential encapsulation and hybrid KEK derivation.
  - **NIST FIPS 204 (`ML-DSA-65`)** (`MlDsa65Keypair`, `verify_ml_dsa_65`, `verify_ml_dsa_65_b64`) with explicit domain contexts for signing control-plane bearer tokens and append-only audit log entries.
  - Wire-compatible byte-for-byte with `@noble/post-quantum` + WebCrypto in `ui/src/lib/pqcCommon.ts`, `ui/src/lib/pqcKem.ts`, `ui/src/lib/pqcDsa.ts`, and `ui/src/lib/pqcMock.ts` (verified by pinned deterministic vectors in `tests/pqc_props.rs`).
- Provides [`EnvelopeKeyProvider`](src/provider.rs) implementing `unbak_core::KeyProvider`.

## Security invariants

- `#![forbid(unsafe_code)]`: 100% safe Rust, zero `openssl` or C dependencies (RustCrypto `ml-kem`, `ml-dsa`, `hkdf`, `aes-gcm`). All unwrapped key material is stored in non-reallocating,
  automatically zeroized `unbak_core::SecretBytes` (`Zeroizing<Box<[u8]>>`) buffers.
- Plaintext secret bytes, KEK bytes, and PQC decapsulation/signing keys are never formatted into `Debug`, `Display`, logs, or errors.
- On Unix, `FileKekProvider` inspects the opened file descriptor to verify it is a regular file,
  caps reads at 1 MiB, and rejects world-accessible or group-writable KEK files
  (`mode & 0o027 != 0`) when strict mode is enabled (the default for `from_env` and
  `from_path(path, true)`).
- **OS memory locking (`mlock`) hook**: To keep `unbak-keys` `#![forbid(unsafe_code)]`, OS page
  locking for hardened worker deployments is provided at the worker process boundary (for example,
  `mlockall(MCL_CURRENT | MCL_FUTURE)` or container swap-off + `RLIMIT_CORE = 0` in `unbak-worker`
  startup), while `SecretBytes` ensures deterministic zeroization on drop without heap reallocation.

## Owner

Governance agent role (`.claude/agents/governance.md`).
