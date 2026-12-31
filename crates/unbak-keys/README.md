# `unbak-keys`

Envelope-encrypted key/secret management and NIST post-quantum cryptography for unbak ([ADR 0008](../../docs/adr/0008-keys-in-metadata-db.md), [ADR 0012](../../docs/adr/0012-rbac-permissions-and-pqc.md)).

## Purpose

- Provides the [`KekProvider`](src/kek.rs) trait and [`FileKekProvider`](src/kek.rs) for loading
  256-bit key-encryption keys (KEKs) from `UNBAK_KEK_FILE` (with multi-KEK rotation support and
  Unix permission hardening).
- Provides [`EnvelopeCipher`](src/envelope.rs) for v1 (`AES-256-GCM`) envelope encryption (currently v1 envelopes only; `WrappedSecret` retains optional `kem_ciphertext` and `pqc_key_id` fields for JSON/SQL schema compatibility):
  - Generates a fresh 256-bit DEK per secret from the OS CSPRNG.
  - Encrypts plaintext under the DEK with length-prefixed `(secret_id, purpose)` AAD.
  - Wraps the DEK under the active KEK with length-prefixed AAD.
  - Supports key rotation via `rewrap_dek` without decrypting or modifying secret ciphertext.
  - Supports batch envelope operations via `prepare_wrap_batch` / `WrapBatch::wrap_all`,
    `wrap_secrets`, `prepare_unwrap_batch` / `UnwrapBatch::unwrap_all`, and `unwrap_secrets`
    (re-exported at the crate root alongside `WrapBatch` and `UnwrapBatch`): these amortize KEK
    fetches and `AES-256-GCM` key schedule expansion across items, zeroize raw KEK material
    immediately after expansion, and allow `WrapBatch::wrap_all` and `UnwrapBatch::unwrap_all` to
    run inside `tokio::task::spawn_blocking`.
- Provides pure-Rust NIST post-quantum primitives in [`pqc.rs`](src/pqc.rs):
  - **NIST FIPS 203 (`ML-KEM-768`)** (`MlKem768Keypair`, `PqcEncryptedEnvelope`, `encapsulate_seal`, `decapsulate_open`; plus `encapsulate_seal_deterministic` behind the `test-support` Cargo feature) with `HKDF-SHA256 + AES-256-GCM` for quantum-resistant browser- and CLI-to-server credential encapsulation and hybrid KEK derivation.
  - **NIST FIPS 204 (`ML-DSA-65`)** (`MlDsa65Keypair`, `MlDsa65VerifyingKey`) with explicit domain contexts for signing control-plane bearer tokens and append-only audit log entries.
  - Wire-compatible byte-for-byte with `@noble/post-quantum` + WebCrypto in `ui/src/lib/pqcCommon.ts`, `ui/src/lib/pqcKem.ts`, `ui/src/lib/pqcDsa.ts`, and `ui/src/lib/pqcMock.ts` (verified by pinned deterministic vectors in `tests/pqc_props.rs`).
- Provides [`EnvelopeKeyProvider`](src/provider.rs) implementing `unbak_core::KeyProvider` (requires the `test-support` Cargo feature).
- Provides external secret store traits, reference validation, and [`ExternalSecretStoreRegistry`](src/external.rs) (`ExternalSecretStoreRegistry::from_env()`) in [`external.rs`](src/external.rs) so connector credentials can be resolved directly at runtime without storing credential ciphertext in the metadata DB, supporting four backends:
  - **AWS Secrets Manager (`aws_secrets_manager`)** (`AwsSecretsManagerStore`): activated when `UNBAK_AWS_SECRETS_REGION` is set, or when `UNBAK_AWS_SECRETS_ENABLED=true` (or `1`) is set alongside `AWS_REGION` / `AWS_DEFAULT_REGION`. Requires `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (with optional `AWS_SESSION_TOKEN`).
  - **HashiCorp Vault (`hashicorp_vault`)** (`HashiCorpVaultStore`): activated when `UNBAK_VAULT_ADDR` is set, or when `UNBAK_VAULT_ENABLED=true` (or `1`) is set alongside ambient `VAULT_ADDR` (ambient `VAULT_ADDR` alone is ignored so developer workstations and CI hosts exporting `VAULT_ADDR` for unrelated tools do not fail startup). Requires `UNBAK_VAULT_TOKEN_FILE`, `UNBAK_VAULT_TOKEN`, `VAULT_TOKEN`, or `UNBAK_VAULT_K8S_ROLE`.
  - **Google Cloud Secret Manager (`gcp_secret_manager`)** (`GcpSecretManagerStore`) and **Azure Key Vault (`azure_key_vault`)** (`AzureKeyVaultStore`): opt-in via `UNBAK_GCP_SECRETS_*` and `UNBAK_AZURE_KEYVAULT_*` environment variables.
  - **Singleflight async token caching (`AsyncTokenCache`, `TokenFileCache`, `StoreTokenCaches`):** `GcpSecretManagerStore`, `AzureKeyVaultStore`, and `HashiCorpVaultStore` share [`StoreTokenCaches`](src/external.rs) to cache authentication tokens without blocking Tokio worker threads. `AsyncTokenCache` serves HTTP-acquired token hits under a short-lived `RwLock` (never held across `.await`) and coalesces concurrent cache misses behind an async `Mutex`, while `TokenFileCache` caches mounted token and JWT files keyed by `(mtime, size)` via `tokio::task::spawn_blocking`; both support generation-based invalidation on authentication rejection.

## Security invariants

- `#![forbid(unsafe_code)]`: 100% safe Rust, zero `openssl` or C dependencies (RustCrypto `ml-kem`, `ml-dsa`, `hkdf`, `aes-gcm`). All unwrapped key material is stored in non-reallocating,
  automatically zeroized `unbak_core::SecretBytes` (`Zeroizing<Box<[u8]>>`) buffers.
- Plaintext secret bytes, KEK bytes, and PQC decapsulation/signing keys are never formatted into `Debug`, `Display`, logs, or errors.
- On Unix, `FileKekProvider` inspects the opened file descriptor to verify it is a regular file,
  caps reads at 1 MiB, and rejects world-accessible or group-writable KEK files
  (`mode & 0o027 != 0`) when strict mode is enabled (the default for `from_env` and
  `from_path(path, true)`).
- **External secret store hardening ([`external.rs`](src/external.rs))**: all external store HTTP
  clients use `rustls` without `openssl`; resolved secret bytes are immediately wrapped in zeroized
  `unbak_core::SecretBytes` (never embedded in errors, `Debug` output, or tracing logs); response
  bodies are capped at 1 MiB (`MAX_EXTERNAL_RESPONSE_BYTES`); and all requests enforce explicit
  timeouts (`EXTERNAL_STORE_REQUEST_TIMEOUT` = `10 s`, `EXTERNAL_STORE_HEALTH_TIMEOUT` = `3 s`).
- **OS memory locking and core-dump limits**: Both `unbak-keys` and `unbak-worker` enforce
  `#![forbid(unsafe_code)]` and run no `mlockall` or `setrlimit` startup hook. `SecretBytes`
  ensures deterministic zeroization on drop without heap reallocation, while operators enforce
  swap-off and core-dump limits at the container or OS level.

## Owner

`control-plane` agent (see `.claude/agents/control-plane.md`).
