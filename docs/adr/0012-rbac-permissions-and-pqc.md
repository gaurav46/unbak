# ADR 0012 · Granular Permission RBAC, Custom Roles, and End-to-End NIST Post-Quantum Cryptography

- Status: accepted (2026-12-07)
- Extends: [ADR 0006 (Deny by default)](0006-deny-by-default.md), [ADR 0008 (Keys in metadata DB)](0008-keys-in-metadata-db.md)

## Context

`unbak` shipped in P1 with five static roles (`viewer`, `data_steward`, `approver`, `operator`, `admin`), Argon2id passwords transported over TLS, opaque random bearer tokens, SHA-256 hash-chained audit logs, and classical `AES-256-GCM` DEK/KEK envelope encryption.

Real governance teams need:

1. **In-console administration of users, custom roles, and fine-grained permissions** — for example, a read-only `compliance_auditor` role that can inspect key metadata and verify the audit log without gaining access to policy approvals, sample unmasking, or pipeline execution.
2. **Defense against "harvest now, decrypt later" (HNDL) and future quantum forgery** across credential transport, long-lived audit trails, bearer tokens, and envelope-encrypted secrets, while preserving `#![forbid(unsafe_code)]`, pure-Rust builds (zero `openssl`), and permissive open-source licensing ([ADR 0007](0007-clean-room-licensing.md)).

## Decision

### 1. Granular Permission Matrix, Custom Roles & Per-User Overrides

- Authorization is governed by **20 colon-namespaced permissions** enforced server-side on every control-plane endpoint:
  - **Catalog & Sources:** `catalog:read`, `connections:manage`, `docs:write`
  - **Classification & Samples:** `classifications:review`, `classifications:rules_manage`, `samples:view_masked`, `samples:unmask`
  - **Policies & Approvals:** `policies:author`, `policies:approve`
  - **Pipelines & Runs:** `pipelines:manage`, `pipelines:dry_run`, `runs:execute`, `runs:diagnostic_logs`
  - **Keys & Audit:** `keys:read`, `keys:manage`, `audit:read`, `notifications:manage`
  - **Administration:** `users:manage`, `roles:manage`, `system:settings_manage`
- **Built-in roles remain seeded with strict separation-of-duties defaults:**
  - `viewer`: `catalog:read`
  - `data_steward`: `catalog:read`, `docs:write`, `classifications:review`, `classifications:rules_manage`, `samples:view_masked`, `policies:author`, `pipelines:dry_run`
  - `approver`: `catalog:read`, `classifications:review`, `samples:view_masked`, `samples:unmask`, `policies:approve`, `keys:read`, `audit:read`
  - `operator`: `catalog:read`, `connections:manage`, `pipelines:manage`, `pipelines:dry_run`, `runs:execute`, `runs:diagnostic_logs`, `notifications:manage`
  - `admin`: all permissions **except** `samples:unmask`, `policies:approve`, and `runs:diagnostic_logs`, preserving separation of duties unless explicitly delegated.
- **Custom roles & per-user overrides:** Administrators holding `roles:manage` can create, edit, and delete unassigned custom roles and customize role permission matrices. Administrators holding `users:manage` can assign multiple roles and attach audited per-user `grant` / `deny` overrides. Effective permissions follow **deny-by-default**:
  $$\text{effective}(u) = \left(\bigcup_{r \in \text{roles}(u)} \text{perms}(r) \cup \text{grants}(u)\right) \setminus \text{denies}(u)$$
  An explicit `deny` override **always** wins over both role grants and `grant` overrides.
- **Six server-enforced administration guardrails:**
  1. **Last-active-admin protection:** The server refuses to deactivate, delete, strip permissions from, or apply a `deny` override that would leave zero active users holding both `users:manage` and `roles:manage`.
  2. **Self-lockout protection:** An administrator cannot deactivate or delete their own account, nor remove their own `users:manage` or `roles:manage` permissions.
  3. **Immediate session revocation:** Deactivating a user, resetting a password, removing a role, shrinking a role's permissions, or adding a `deny` override immediately revokes all active bearer tokens for the affected user(s).
  4. **High-risk permission confirmation & auditing:** Granting `samples:unmask`, `policies:approve`, `runs:diagnostic_logs`, `keys:manage`, `users:manage`, `roles:manage`, or `system:settings_manage` — as well as updating, revoking sessions on, resetting passwords for, or deleting accounts with approver/SoD-excluded permissions — requires explicit UI confirmation where applicable and records `high_risk: true` in the signed audit log.
  5. **Unconditional four-eyes separation:** Even if a custom role or override grants both `policies:author` and `policies:approve`, `author_id != approver_id` remains unconditionally enforced server-side.
  6. **Privilege-subset, non-self-escalation, target-dominance & scoped approver delegation:** Under the store write lock, user and role mutations re-verify the caller's live permissions, block self-escalation on one's own account or assigned roles, and enforce `granted_permissions ⊆ actor.permissions` and `target_prev_perms ⊆ actor.permissions` for all role mutations (`create_role`, `update_role`, `delete_role`) and all non-admin callers. To prevent a day-one provisioning deadlock where `admin` omits `samples:unmask`, `policies:approve`, and `runs:diagnostic_logs`, active **full administrators** holding both `users:manage` and `roles:manage` receive scoped delegation (`delegable_permissions(actor) = actor.permissions ∪ {samples:unmask, policies:approve, runs:diagnostic_logs}`) when provisioning or managing *other* user accounts (`create_user_admin`, `update_user`, `reset_user_password`, `revoke_user_sessions`, `delete_user`). Narrow `users:manage`-only callers (without `roles:manage`) receive no delegation, and delegation never applies to the caller's own account or to role definitions.

### 2. End-to-End NIST Post-Quantum Cryptography (FIPS 203 & FIPS 204)

All post-quantum cryptography uses pure-Rust, `#![forbid(unsafe_code)]`, permissive-licensed RustCrypto crates (`ml-kem` 0.3, `ml-dsa` 0.1, `hkdf` 0.13) on the server (`crates/unbak-keys`, `crates/unbak-server`) and audited zero-dependency `@noble/post-quantum` + WebCrypto in the browser (`ui/src/lib/pqcCommon.ts`, `pqcKem.ts`, `pqcDsa.ts`, `pqcMock.ts`, `pqcVerify.worker.ts`, and `pqcVerifyClient.ts`).

1. **Application-layer credential and secret encapsulation (`NIST FIPS 203 ML-KEM-768`):**
   - `GET /api/crypto/pqc-keys` publishes the server's active `ML-KEM-768` encapsulation key (1,184 bytes) and `ML-DSA-65` verifying keys (1,952 bytes) with SHA-256 fingerprints.
   - `POST /api/crypto/pqc-challenge` (public, capped at `PQC_CHALLENGE_MAX_BODY_BYTES` and `DEFAULT_PQC_CHALLENGE_CONCURRENCY_LIMIT`) issues a 60-second stateless, HMAC-SHA256-authenticated base64url challenge token (`nonce || expires_at || key_id || tag`) scoped to the active `ML-KEM-768` `key_id`, storing zero server-side state for unredeemed challenges.
   - Before calling `POST /api/auth/login`, `POST /api/auth/change-password`, `POST /api/invitations/{token}/accept`, `POST /api/auth/password-reset/{token}/confirm`, `POST /api/users`, `POST /api/users/{id}/reset-password`, `POST /api/keys` (`pqc_encrypted_secret`), or `PATCH /api/keys/{id}` (`pqc_encrypted_secret`), the client fetches a fresh challenge, sets `PqcEncryptedEnvelope.challenge`, encapsulates a fresh `ML-KEM-768` shared secret, derives a 256-bit AES-GCM key via `HKDF-SHA256` with `salt = SHA-256(kem_ciphertext)` and `info = "unbak:pqc-cred:ml-kem-768:v1\0" || aad`, and encrypts the credential or secret with `AES-256-GCM`. AAD binds `<op>:<principal>:<challenge>` across all eight endpoints:
     - `auth.login:<username>:<challenge>` (`POST /api/auth/login`)
     - `auth.change-password.current:<user_id>:<challenge>` & `auth.change-password.new:<user_id>:<challenge>` (`POST /api/auth/change-password`)
     - `auth.invite.accept:<invitation_id>:<challenge>` (`POST /api/invitations/{token}/accept`)
     - `auth.password-reset.confirm:<reset_id>:<challenge>` (`POST /api/auth/password-reset/{token}/confirm`)
     - `users.create:<username>:<challenge>` (`POST /api/users`)
     - `users.reset-password:<user_id>:<challenge>` (`POST /api/users/{id}/reset-password`)
     - `keys.create:<name>:<purpose>:<challenge>` (`POST /api/keys`)
     - `keys.update:<secret_id>:<purpose>:<challenge>` (`PATCH /api/keys/{id}`)
   - **Two-phase challenge consumption & bounded replay protection:** Decapsulation validates the challenge MAC, expiry, active `key_id`, eviction watermark, and replay caches before releasing locks and running `ML-KEM-768 + HKDF-SHA256 + AES-256-GCM` decapsulation inside `tokio::task::spawn_blocking`. Only after `decapsulate_open` succeeds does Phase 2 atomically re-validate and record both the consumed challenge nonce (`MAX_CONSUMED_PQC_CHALLENGES = 8,192`, with a monotonic eviction watermark so capacity-evicted unexpired nonces can never be replayed) and the bounded envelope replay cache (`SHA-256` length-prefixed digest of `(key_id, kem_ciphertext, nonce)`, 600-second TTL, max 8,192 entries) behind a dedicated mutex decoupled from the global store `RwLock`. Rotating `ML-KEM-768` rotates the ephemeral challenge MAC key, clears consumed nonces, and resets the eviction watermark so all pre-rotation challenges are immediately invalidated.
   - No plaintext password or browser-uploaded secret appears in browser HTTP request payloads. Legacy CLI plaintext login over TLS remains accepted for script compatibility and is tagged `plaintext-over-tls` in audit metadata, while PQC requests record `ML-KEM-768+HKDF-SHA256+AES-256-GCM`.
2. **Post-quantum signed bearer tokens (`NIST FIPS 204 ML-DSA-65`):**
   - Issued tokens use format `unbak_pqt_<base64url(claims_json)>.<base64url(ml_dsa65_signature)>` signed with domain context `unbak:pqc-token:ml-dsa-65:v1`.
   - Every authenticated request verifies **both** the `ML-DSA-65` signature (against active or retained retired token-signing keys) **and** the SHA-256 token hash in `api_tokens`, guaranteeing immediate server-side revocation.
3. **Quantum-safe tamper-evident audit log (`SHA-256` chain + `NIST FIPS 204 ML-DSA-65`):**
   - Every audit entry links `prev_hash → entry_hash` via SHA-256 and attaches a detached `ML-DSA-65` signature over `entry_hash` using domain context `unbak:pqc-audit:ml-dsa-65:v1`.
   - `GET /api/audit` supports paginated listing (`DEFAULT_AUDIT_PAGE_LIMIT = 100`, `MAX_AUDIT_PAGE_LIMIT = 500`).
   - `GET /api/audit/verify` verifies the full SHA-256 chain and all `ML-DSA-65` signatures server-side inside `tokio::task::spawn_blocking`, guarded by `audit_verify_semaphore` (returning `TooManyRequests` on permit timeout). The Governance Console additionally performs **independent client-side verification** off the main thread via `ui/src/lib/pqcVerify.worker.ts` and `ui/src/lib/pqcVerifyClient.ts` (with a chunked fallback when Web Workers are unavailable) using `@noble/post-quantum` against the published active and retired `ML-DSA-65` verifying keys.
4. **Envelope encryption in `unbak-keys` (`AES-256-GCM` v1 + PQC key-derivation primitive):**
   - `EnvelopeCipher` currently implements classical v1 (`AES-256-GCM`) envelopes only ([ADR 0008](0008-keys-in-metadata-db.md)), with key rotation via `rewrap_dek`. `WrappedSecret` and the `secrets` table retain optional `kem_ciphertext` and `pqc_key_id` columns for schema compatibility, and `derive_hybrid_kek` remains available in `crates/unbak-keys/src/pqc.rs` for `HKDF-SHA256` hybrid key derivation.
5. **Key rotation with continuous verifiability:**
   - `POST /api/crypto/pqc-keys/rotate` (requiring `keys:manage`) rotates active `ML-KEM-768` and/or `ML-DSA-65` keypairs, archives retired `ML-DSA-65` verifying keys in `pqc_keys` so pre-rotation audit entries and unexpired tokens remain verifiable, and writes a signed `pqc.keys.rotate` audit record.

### 3. Schema & Cross-Language Interoperability

- Reversible Postgres migration `migrations/0002_rbac_permissions_pqc.up.sql` (and `.down.sql`) adds `roles`, `role_permissions`, `user_permission_overrides`, and `pqc_keys`, relaxes `role_bindings.role` to reference `roles(name)`, and adds PQC signature/key columns on `audit_log`, `api_tokens`, and `secrets`.
- Deterministic FIPS 203 and FIPS 204 test vectors are pinned identically in both `crates/unbak-keys/tests/pqc_props.rs` and `ui/src/lib/pqc.test.ts`, proving byte-for-byte wire compatibility between RustCrypto and `@noble/post-quantum` + WebCrypto.

## Consequences

- **Positive:** Administrators can delegate narrowly scoped roles (e.g., auditors, regional operators) through the UI without loosening four-eyes or self-lockout guarantees, and sensitive credentials, tokens, audit logs, and DEKs gain standardized NIST FIPS 203/204 quantum resistance with zero native C/OpenSSL build dependencies.
- **Trade-offs:**
  - `ML-DSA-65` signatures (3,309 bytes) and `ML-KEM-768` ciphertexts (1,088 bytes) increase per-entry audit storage and bearer token header sizes (~4.6 KB per `Authorization` header), well within standard HTTP/2 and reverse-proxy header limits (default 8–16 KB).
  - **Local-auth target-dominance exception for approver lifecycle management:** Because local authentication has no external IdP password-recovery path, scoped approver delegation allows an active full administrator (`users:manage` + `roles:manage`) to reset another local approver's password, revoke their sessions, deactivate/reactivate, or delete the account. This is an explicitly accepted local-auth trade-off over unconditional target-dominance: a malicious full admin could take over a local approver's credentials out-of-band, which is mitigated by mandatory `high_risk: true` `ML-DSA-65`-signed audit entries on every such action, immediate session revocation, strict non-self-escalation, and unconditional four-eyes enforcement (`author_id != approver_id`). Production deployments requiring strict cryptographic four-eyes isolation of approver credentials from local administrators should use external OIDC/SSO identity provider authentication once available.
- **Operational note:** Operators running reverse proxies with very low header-size limits should keep `Authorization` header buffers at ≥ 8 KiB to accommodate `ML-DSA-65` signed bearer tokens.

## Implementation Updates (2026-12-13)

Subsequent server hardening in `crates/unbak-server` extends the accepted design above while preserving all original guarantees:

- **Three additional server-enforced RBAC guardrails:** Beyond the original five guardrails, `MetadataStore` implementations (`crates/unbak-server/src/store.rs`, `crates/unbak-server/src/store_memory.rs`) atomically re-verify the caller under the write lock/transaction and enforce three privilege-escalation guardrails across user and role mutations (returning `403 Forbidden` on violation):
  1. **Privilege-subset (`⊆ actor.permissions`):** Creating or updating a user or role (`create_user_admin`, `update_user`, `create_role`, `update_role`) cannot grant any permission the caller does not currently hold (subject to the 2026-12-14 scoped approver delegation addendum below for full administrators managing other users).
  2. **Non-self-escalation:** A caller cannot add any new permission to their own account (`update_user` when `user_id == actor.id()`) or to any role currently assigned to them (`update_role`).
  3. **Target-dominance (`target_prev_perms ⊆ actor.permissions`):** A caller cannot update, reset the password of, revoke sessions for, or delete another user (`update_user`, `reset_user_password`, `revoke_user_sessions`, `delete_user`), nor update (including metadata-only edits) or delete a role (`update_role`, `delete_role`), if the target holds any permission the caller lacks (subject to the 2026-12-14 scoped approver delegation addendum below).
- **Hash-first token lookup before offloaded `ML-DSA-65` verification:** `authenticate_bearer_token` (`crates/unbak-server/src/auth.rs`) first performs an O(1) SHA-256 token hash and active-user lookup (`authenticate_secret_hash_only`) before invoking `MetadataStore::verify_pqc_token`, which offloads `ML-DSA-65` signature verification onto `tokio::task::spawn_blocking` (`crates/unbak-server/src/store_memory.rs`). Unknown, expired, or revoked tokens are therefore rejected before spending PQC verification CPU, and the verified token subject is confirmed to match the active user ID.
- **Audit verification HTTP method:** Server-side audit chain and `ML-DSA-65` signature verification is exposed at `GET /api/audit/verify` (`crates/unbak-server/src/api.rs`), rather than `POST /api/audit/verify`.

## Implementation Updates (2026-12-14 · Scoped Approver Delegation Addendum)

- **Full-administrator gating (`users:manage` + `roles:manage`):** To resolve the day-one provisioning deadlock where built-in `admin` omits `samples:unmask` and `policies:approve`, active full administrators holding **both** `users:manage` and `roles:manage` receive `delegable_permissions(actor) = actor.permissions ∪ {samples:unmask, policies:approve}` strictly when creating or managing *other* user accounts (`create_user_admin`, `update_user`, `reset_user_password`, `revoke_user_sessions`, `delete_user`). Narrow `users:manage`-only callers (without `roles:manage`) receive no delegation, and delegation never applies to the caller's own account or to role definitions (`create_role`, `update_role`, `delete_role`).
- **Audited local-auth trade-off & production OIDC/SSO guidance:** Retaining `reset_user_password` and `delete_user` for full administrators over other local approver accounts accepts a local-auth password-reset trade-off so operators are not locked out without an external IdP. Every approver-touching mutation emits a `high_risk: true` `ML-DSA-65`-signed audit record and revokes active sessions immediately, while `author_id != approver_id` stays unconditionally enforced. Production deployments requiring strong cryptographic four-eyes separation between administrators and approvers should integrate external OIDC/SSO authentication so administrators never control approver credentials.
- **Self-service PQC password change, server-side logout, personal API tokens, and `classifications:rules_manage` (2026-12-14):**
  - `Permission::ALL` expanded to **17** permissions with `classifications:rules_manage` (granted by default to `data_steward` and `admin`) governing custom classification rule packs (`0011_custom_rule_packs`).
  - Authenticated users can mint up to 25 active personal `ML-DSA-65` API tokens (`GET/POST /api/auth/tokens`, `DELETE /api/auth/tokens/{id}`, preset lifetimes `7–365` days) that inherit live effective RBAC permissions (optionally narrowed via immutable permission-subset `scopes` and tracked via throttled `last_used_at` as detailed in the 2026-12-23 addendum below; zero self-escalation, four-eyes intact), store only SHA-256 hashes at rest, and support isolated single-token revocation.
  - Self-service password change (`POST /api/auth/change-password`) seals both current and new passwords under `POST /api/crypto/pqc-challenge` with separate AADs (`auth.change-password.current:<user_id>:<challenge>` and `auth.change-password.new:<user_id>:<challenge>`), re-verifies the current password under `Argon2Limiter`, and revokes all other sessions; `POST /api/auth/logout` revokes the caller's current token immediately and closes matching WebSocket sessions with `4401`.

## Implementation Updates (2026-12-21 · Wave 7 Outbound Notifications Addendum)

- **`notifications:manage` permission (`Permission::ALL` expanded to 18):** `Permission::ALL` (`crates/unbak-server/src/models.rs`) expanded from 17 to **18** colon-namespaced permissions with `notifications:manage` (`Permission::NotificationsManage`), categorized under **Keys & Audit** and granted by default to built-in `operator` and `admin` roles. It governs outbound Slack, signed HTTPS webhook, and Email/SMTP alert channel configuration, synchronous SSRF-checked test alerts, and delivery log inspection — originally in the **Alert Channels & Webhooks** tab on `Security & Audit`, and as of Wave 49 gating the standalone **Alerts & Webhooks** screen at `/alerts` (`ui/src/screens/AlertsScreen.tsx`, `ui/src/lib/router.ts`), with legacy `/security?tab=notifications` URLs redirecting to `/alerts`.

## Implementation Updates (2026-12-22 · Secret Lifecycle, Credential-Key Discovery & Webhook Signing Addendum)

- **In-place PQC secret updates & deletion (`PATCH /api/keys/{id}`, `DELETE /api/keys/{id}`):** Holders of `keys:manage` can update logical secret metadata, re-wrap under a target KEK, or replace user-supplied secret material in place via `PATCH /api/keys/{id}` (sealing `pqc_encrypted_secret` under `POST /api/crypto/pqc-challenge` with AAD `keys.update:<secret_id>:<purpose>:<challenge>`), and delete unreferenced secrets via `DELETE /api/keys/{id}`.
- **Scoped credential-key discovery (`GET /api/connections/credential-keys`):** Callers holding `connections:manage` or `keys:read` can list only connector-selectable secrets (`is_selectable_connector_secret_purpose`: primary credentials in `ALLOWED_CREDENTIAL_SECRET_PURPOSES`, SSH tunnel keys, and mTLS client certificates) for connector configuration without requiring full `keys:read` access to de-identification or signing keys.
- **Webhook signing purpose allow-list & `keys:manage` RBAC gating:** Attaching a signing secret (`secret_id`) is restricted to `generic_webhook` notification channels and requires a secret whose `purpose` is in `ALLOWED_WEBHOOK_SECRET_PURPOSES` (`webhook_signing`). Attaching or changing a notification channel signing secret, or changing the destination URL of a signed notification channel, additionally requires `keys:manage` (returning `403 Forbidden` otherwise).

## Implementation Updates (2026-12-23 · Wave 24C Personal API Token Scopes & Activity Tracking Addendum)

- **Optional immutable permission-subset `scopes` (`POST /api/auth/tokens`):** Personal `ML-DSA-65` API tokens accept an optional immutable `scopes` (`Option<Vec<Permission>>`) list on creation, exposed on `ApiTokenSummary`. `validate_api_token_scopes` (`crates/unbak-server/src/store.rs`) rejects empty scope lists and any permission not currently held by the caller, deduplicating valid subsets into canonical order. Omitting `scopes` (`None`) preserves legacy full live-permission inheritance. On every authenticated request, `InMemoryStore::authenticate_token` (`crates/unbak-server/src/store_memory.rs`) intersects `scopes` with the owner's live effective RBAC permissions, preserving zero self-escalation, immediate revocation on permission downgrade, and unconditional four-eyes enforcement (`author_id != approver_id`).
- **Throttled `last_used_at` activity tracking:** `ApiTokenSummary` exposes `last_used_at` (`Option<Timestamp>`), updated on a best-effort, non-blocking basis during token authentication and throttled to at most once per `API_TOKEN_LAST_USED_THROTTLE_SECS = 300` seconds (`crates/unbak-server/src/store.rs`) so read-heavy traffic does not contend on write locks.

## Implementation Updates (2026-12-28 · Dual-Tier Diagnostic Run Logs & SoD Boundary Addendum)

- **`runs:diagnostic_logs` permission (`Permission::ALL` expanded to 19):** `Permission::ALL` (`crates/unbak-server/src/models.rs`) expanded from 18 to **19** colon-namespaced permissions with `runs:diagnostic_logs` (`Permission::RunsDiagnosticLogs`), categorized under **Pipelines & Execution** and marked `is_high_risk() == true`. It gates opt-in diagnostic run logging (`diagnostic_logging: true` on `POST /api/pipelines/{id}/runs`) and viewing/downloading unredacted diagnostic run logs (`mode=diagnostic` on `GET /api/runs/{id}/logs` and `/download`).
- **Separation of duties with `samples:unmask`:** Because diagnostic run logs may retain unredacted data values from failed transform expressions (while still scrubbing credentials/URIs/tokens), `runs:diagnostic_logs` is **excluded from the built-in `admin` role** alongside `samples:unmask` and `policies:approve`. This prevents default administrators from using diagnostic run logs as an unmasked-PHI/PII side channel bypassing `samples:unmask`. Built-in `operator` retains `runs:diagnostic_logs` for pipeline troubleshooting, and full administrators (`users:manage` + `roles:manage`) can delegate `runs:diagnostic_logs` (or assign `operator`) to *other* user accounts with `high_risk: true` signed auditing while strict non-self-escalation blocks self-granting.

## Implementation Updates (2026-12-28 · Live Runtime Environment Settings Addendum)

- **`system:settings_manage` permission (`Permission::ALL` expanded to 20):** `Permission::ALL` (`crates/unbak-server/src/models.rs`) expanded from 19 to **20** colon-namespaced permissions with `system:settings_manage` (`Permission::SystemSettingsManage`), categorized under **Administration**, marked `is_high_risk() == true`, and granted by default to the built-in `admin` role. It gates reading (`GET /api/system/settings`), overriding (`PUT /api/system/settings/{key}`), and resetting (`DELETE /api/system/settings/{key}`) runtime environment settings, preventing lower-privilege users from inspecting host paths (`allowed_backup_dir`), listener bindings (`bind`), or CORS allow-lists (`cors_origins`).
- **Runtime guardrails:** Every override and reset is serialized with in-memory snapshot application and recorded as an `ML-DSA-65`-signed audit entry (`system.settings.override`, `system.settings.reset`). Enabling `probe_allow_loopback` (`dev_only`) live requires starting `unbak-server` with `--probe-allow-loopback`, and runtime export byte caps (`audit_export_max_bytes`, `usage_export_max_bytes`) remain bounded by `MAX_RUNTIME_EXPORT_MAX_BYTES` (`16 MiB`) and reserved through `ByteBudget`.
