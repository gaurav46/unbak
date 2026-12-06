# `unbak-keys`

Envelope-encrypted key and secret management for unbak ([ADR 0008](../../docs/adr/0008-keys-in-metadata-db.md)).

## Purpose

- Provides the [`KekProvider`](src/kek.rs) trait and [`FileKekProvider`](src/kek.rs) for loading
  256-bit key-encryption keys (KEKs) from `UNBAK_KEK_FILE` (with multi-KEK rotation support and
  Unix permission hardening).
- Provides [`EnvelopeCipher`](src/envelope.rs) for AES-256-GCM envelope encryption:
  - Generates a fresh 256-bit DEK per secret from the OS CSPRNG.
  - Encrypts plaintext under the DEK with length-prefixed `(secret_id, purpose)` AAD.
  - Wraps the DEK under the active KEK with length-prefixed `(secret_id, kek_id, "dek-wrap")` AAD.
  - Supports KEK rotation via `rewrap_dek` without decrypting or modifying secret ciphertext.
- Provides [`EnvelopeKeyProvider`](src/provider.rs) implementing `unbak_core::KeyProvider`.

## Security invariants

- `#![forbid(unsafe_code)]`: 100% safe Rust. All unwrapped key material is stored in non-reallocating,
  automatically zeroized `unbak_core::SecretBytes` (`Zeroizing<Box<[u8]>>`) buffers.
- Plaintext secret bytes and KEK bytes are never formatted into `Debug`, `Display`, logs, or errors.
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
