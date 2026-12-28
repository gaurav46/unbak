# ADR 0008 · Keys and secrets stored encrypted in the metadata DB (envelope encryption)

- Status: accepted (2026-12-06)

## Context
unbak needs tokenization, date-shift and fake-seed keys, backup certificates (.pvk/.pfx/PEM) with
their passwords, TDE certificates, and connection credentials. For now, no external key manager is
required.

## Decision
- Every secret is stored in the `secret` table as **AES-256-GCM ciphertext** under its own random
  **DEK**, with the secret's id and purpose as associated data.
- Each DEK is stored **wrapped** by a **KEK**. The KEK is **never stored in the database**. It is
  supplied to the server and workers as a mounted secret file (`UNBAK_KEK_FILE`), and multiple KEKs
  are identified by `kek_id` so they can be rotated (re-wrapping DEKs is a background job, and the
  data does not need re-encrypting).
- Unbak generates tokenization keys (256-bit, from the OS CSPRNG). Users upload certificates through
  the UI or CLI, and they are encrypted on arrival. Plaintext is never logged, returned by the API
  after upload, or written to disk.
- Workers receive only the wrapped secrets their leased partition needs, unwrap them in `mlock`ed,
  zeroizing buffers, and drop them when the partition ends.
- The `KeyProvider` / `KekProvider` traits keep Vault, Azure Key Vault, AWS KMS and GCP KMS as later
  drop-in providers (P4).

## Consequences
- Stealing a DB dump yields nothing without the KEK, so the deployment must keep the KEK in a
  separate secret store with narrow access (risk R7).
- Losing the KEK makes every secret unrecoverable, and with it the continuity of every token. The
  docs require a KEK backup procedure.
- Admins can rotate keys from the UI. KEK rotation re-wraps the DEK under the target KEK and
  increments the key version while preserving the underlying key material and tokenization join
  continuity with earlier loads.

## Implementation status
The workspace `Cargo.toml` enforces `unsafe_code = "forbid"`, so `crates/unbak-keys/src/lib.rs`
remains 100% safe Rust and does **not** issue per-buffer `mlock` syscalls. Unwrapped key material
is held in non-reallocating, zeroizing `unbak_core::SecretBytes` (`Zeroizing<Box<[u8]>>`) buffers;
`unbak-worker` also enforces `#![forbid(unsafe_code)]` and runs no `mlockall` or `setrlimit`
startup hook, so operators handle swap-off and core-dump limits at the container or OS level.

`unbak-server` exposes `GET /api/keys/metadata` (gated on `keys:read` or `keys:manage`) to return
`{ active_kek_id, external_backends }` without exposing key bytes for active KEK and external
backend discovery, and treats `CreateSecretRequest.kek_id` on `POST /api/keys` as optional so
omitted, `null`, or blank values default to the server's active KEK ID.

Connector and operational credentials (`connection_credential`, `ssh_tunnel_credential`,
`tls_client_cert`, `backup_cert`, `webhook_signing`, `smtp_credential`) may optionally use an
external secret store backend (`aws_secrets_manager`, `gcp_secret_manager`, `azure_key_vault`, or
`hashicorp_vault`) configured in `unbak-server` and `unbak-worker`, storing only non-sensitive
reference pointers (`storage_backend`, `external_ref`) in `secrets` and resolving payloads directly
into ephemeral `SecretBytes` buffers on demand. Server-generated de-identification keys
(`tokenization`, `date_shift`, `fake_seed`) remain strictly on `internal_envelope` (`UNBAK_KEK_FILE`)
to preserve deterministic join continuity and offline envelope encryption.
