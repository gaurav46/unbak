# 7 · Security

This document separates active, code-verified runtime and CI protections (**Implemented Controls**) from roadmap items not yet implemented (**Planned Controls**).

## Implemented Controls

### Threats and active controls

| Threat | Control |
|---|---|
| Hostile backup files (from third parties) | Safe Rust (`#![forbid(unsafe_code)]`), checked arithmetic, a length check on every header field, decompression-bomb limits (a block can't claim more than 64 KiB × unit), all data-scaling allocations through `ByteBudget`, fuzz targets in `fuzz/fuzz_targets/`, and a sandboxed worker deployment profile (read-only root, no inbound port, resource limits) |
| Key exposure (backup certificates and passwords, tokenization and date-shift keys) | **Envelope encryption in the metadata DB & external secret store references** ([ADR 0008](../adr/0008-keys-in-metadata-db.md), [ADR 0012](../adr/0012-rbac-permissions-and-pqc.md)): `crates/unbak-keys` enforces `#![forbid(unsafe_code)]` and unwraps key material into non-reallocating `Zeroizing` `SecretBytes` buffers (`Zeroizing<Box<[u8]>>`) deterministically zeroized on drop. Each DB-stored secret is encrypted with its own DEK (AES-256-GCM, its id as AAD), and the DEK is wrapped only by a v1 `AES-256-GCM` KEK that is **never stored in the DB**. The KEK is mounted as a secret file (`UNBAK_KEK_FILE`), rotatable, with a key id per row. Connector credentials may also reference external secret stores (`crates/unbak-keys/src/external.rs`: AWS Secrets Manager, Google Cloud Secret Manager, Azure Key Vault, or HashiCorp Vault) without storing ciphertext in the metadata DB. Never in argv, env (except the KEK path), logs, or errors. EKM-held keys are refused |
| Database dump or backup of the metadata DB is stolen | Holds only ciphertext and wrapped DEKs. Useless without the KEK, which lives in a separate secret store, and the docs say so plainly |
| PHI leaving by mistake | Deny by default, mandatory projection pushdown, lower-env validation, four-eyes approval (unconditional `author_id != approver_id`), canary leak scan in tests/CI |
| PHI in the control plane | Samples are masked by default, unmasking requires the `samples:unmask` permission (enforced server-side and reflected in the UI) and is audited, and the server never streams row data |
| PHI in logs, traces, errors | Typed `Sensitive<T>` wrappers with redacting `Debug`/`Display` and the canary log scan |
| Over-privileged sinks | The ClickHouse user may INSERT only into stage/scratch tables. Swaps are done by a separate role used only by the commit step. Object-store credentials are scoped to the sink's prefix |
| Object-store access | Source credentials are read-only and scoped to one container or prefix, and expire where the provider allows |
| Auth, sessions, RBAC & harvest-now-decrypt-later credentials | Argon2id password hashing with per-instance concurrency limiting (`DEFAULT_ARGON2_MAX_CONCURRENCY = 4`, reserving headroom for admin mutations) + browser-to-server **NIST FIPS 203 `ML-KEM-768` + `HKDF-SHA256` + `AES-256-GCM`** credential encapsulation (zero plaintext passwords leave the browser), **NIST FIPS 204 `ML-DSA-65`** signed bearer tokens (`unbak_pqt_...`) verified with O(1) SHA-256 hash and active-user lookup before `spawn_blocking` PQC signature verification, granular 21-permission RBAC with custom roles and `deny`-wins overrides, and server-enforced administration guardrails covering last-active-admin, self-lockout, immediate session revocation, high-risk auditing, four-eyes separation, privilege-subset, non-self-escalation, and target-dominance ([ADR 0012](../adr/0012-rbac-permissions-and-pqc.md)) |
| HTTP & WebSocket resource exhaustion / CSWSH | `POST /api/auth/login` enforces concurrency load shedding (HTTP `429`), a `16 KiB` body limit (`LOGIN_MAX_BODY_BYTES`), and a `10 s` request timeout (`DEFAULT_LOGIN_REQUEST_TIMEOUT`); non-WebSocket HTTP routes enforce a `30 s` default timeout (`DEFAULT_HTTP_REQUEST_TIMEOUT`). `POST /api/worker/discovery/{job_id}/complete` accepts up to `64 MiB` (`DISCOVERY_COMPLETE_MAX_BODY_BYTES`) because it lists every column of the source, checks `worker:execute` and acquires a concurrency slot (`DEFAULT_DISCOVERY_COMPLETE_CONCURRENCY_LIMIT = 2`, returning `429` when full) before it reads the body. `GET /api/events/ws` enforces `Origin` validation (HTTP `403`), `16 KiB` message/frame caps, `64` isolated pre-auth handshake slots (`DEFAULT_MAX_WS_PRE_AUTH_CONNECTIONS`), `1024` global and `16` per-user authenticated socket caps (`DEFAULT_MAX_WS_CONNECTIONS_PER_USER`) with RFC 6455 close code `1013`, and O(1) SHA-256 `token_hash` re-validation on steady-state `Ping` frames and `DEFAULT_WS_AUTH_RECHECK_INTERVAL` (`60 s`) ticks (reserving full `ML-DSA-65` verification for initial auth and in-band `Auth` rotations; [ADR 0013](../adr/0013-realtime-websockets-sharedworker.md)) |
| Tamper with or forge audit trail | Append-only, SHA-256 hash-chained `audit_log` with detached **NIST FIPS 204 `ML-DSA-65`** signatures on every entry, archived retired verifying keys across rotations, server verification at `GET /api/audit/verify` offloaded to `spawn_blocking` and concurrency-limited (`MAX_CONCURRENT_AUDIT_VERIFICATIONS = 2`, returning `429` on permit timeout), and independent off-thread browser-side verification |
| Supply chain & CI checks | `cargo-deny` (`licenses`, `advisories`, `bans`, `sources`; blocks GPL/AGPL and `openssl`) runs in `.github/workflows/ci.yml`, pinned Rust toolchain (`rust-toolchain.toml`), pure-Rust PQC (`ml-kem`, `ml-dsa`, `@noble/post-quantum`, zero `openssl`), opt-in CodeQL (`.github/workflows/codeql.yml`), Dependency Review (`.github/workflows/dependency-review.yml`), and OpenSSF Scorecard (`.github/workflows/scorecard.yml`) workflows gated on `vars.ENABLE_CODE_SCANNING == 'true'`, plus `.github/workflows/release.yml` generating CycloneDX (Rust) and SPDX (container) SBOMs for tagged releases (`v*`) and manual `workflow_dispatch` dry-runs alongside keyless `cosign` signatures and SLSA build provenance attestations (`actions/attest-build-provenance`) on tagged releases |

## Planned Controls

The following controls are planned roadmap items and are **not** yet implemented or enforced in the current runtime or PR CI:

- **Process-level worker memory locking (`mlockall`):** Calling `mlockall` and disabling core dumps at hardened worker startup (keeping `unbak-keys` 100% safe Rust without `unsafe` `mlock` calls).
- **Automated 7-day sample retention TTL:** Time-bound background expiry and pruning of stored column samples.
- **Encrypted LOB spill files:** Encrypting temporary LOB spill files with an ephemeral in-memory key under a strict disk quota and deleting them on exit.
- **WORM audit anchors:** Periodically exporting signed audit-chain checkpoints/anchors to external WORM storage.
- **Additional PR CI scanners and checks:** Running `cargo-audit`, `npm audit`, custom Semgrep rules (for "no value formatting" and "no `unsafe`"), and PR-level SBOM/provenance verification checks (complementing the release-time SBOM, keyless `cosign`, and SLSA provenance workflow in `.github/workflows/release.yml`).

## Open-source specifics

- **Vulnerability disclosure:** `SECURITY.md` with a private reporting channel (GitHub private
  advisories) and a response SLA. Decoder crashes found by fuzzing count as security issues until triaged.
- **Contributions to security-critical crates** (decoders, keys, de-id, policy, auth) need a
  maintainer review plus the `security-reviewer` pass, and CODEOWNERS enforces it.
- **Static analysis:** clippy (`-D warnings` workspace-wide and pedantic set for critical crates),
  `cargo-deny`, fuzzing smoke runs in CI (OSS-Fuzz application once public), and opt-in CodeQL /
  Dependency Review / OpenSSF Scorecard workflows when `ENABLE_CODE_SCANNING == 'true'`.
- **No secrets in CI for PRs from forks.** Scale tests and anything credentialed run only on
  maintainer-approved workflows.
