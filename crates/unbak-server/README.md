# unbak-server

Axum control-plane REST & WebSocket API, granular permission RBAC & custom role management, end-to-end NIST post-quantum cryptography (FIPS 203 `ML-KEM-768` + FIPS 204 `ML-DSA-65`), four-eyes policy approval workflow, tamper-evident audit log, partition lease queue, and OpenAPI 3.1 specification publisher for unbak ([ADR 0012](../../docs/adr/0012-rbac-permissions-and-pqc.md), [ADR 0013](../../docs/adr/0013-realtime-websockets-sharedworker.md)).

## Owner

`control-plane` agent (see `.claude/agents/control-plane.md`).

## Invariants

- `#![forbid(unsafe_code)]`.
- **Never streams raw row data.** Sample values are stored masked; unmasking requires the
  `samples:unmask` permission, a non-empty business justification, and writes both `sample_access`
  and `audit_log`.
- **Granular 21-permission RBAC, custom roles & overrides (ADR 0012):** every endpoint enforces a
  specific colon-namespaced `Permission` (`catalog:read`, `connections:manage`, `docs:write`,
  `classifications:review`, `classifications:rules_manage`, `samples:view_masked`, `samples:unmask`,
  `policies:author`, `policies:approve`, `pipelines:manage`, `pipelines:dry_run`, `runs:execute`,
  `runs:diagnostic_logs`, `worker:execute`, `keys:read`, `keys:manage`, `audit:read`,
  `users:manage`, `roles:manage`, `notifications:manage`, `system:settings_manage`).
  Five built-in roles
  (`viewer`, `data_steward`, `approver`, `operator`, `admin`) preserve separation-of-duties defaults,
  while `/api/users`, `/api/roles`, `/api/groups`, and `/api/permissions` support custom roles,
  native user groups with RBAC role inheritance (`resolve_effective_permissions_with_groups`), and
  per-user `grant`/`deny` overrides (`deny` always wins). Custom classification rule packs are managed via
  `/api/classification-rules` (`GET`, `POST`, `PATCH /{id}`, `DELETE /{id}`), validated with
  `unbak-classify`'s bounded regex compiler (`RulePack::compile`), audited, and dispatched to
  workers on `POST /api/worker/discovery/lease`.
- **Admin safety guardrails:**
  - **Privilege-subset, non-self-escalation, target-dominance & scoped approver delegation:** user
    and role mutations re-verify the caller's live permissions under the store write lock (failing
    closed if deleted or demoted), block self-escalation on one's own account or assigned roles,
    and enforce `granted_permissions ⊆ actor_perms` and `target_prev_perms ⊆ actor_perms` across
    all role mutations (`create_role`, `update_role`, `delete_role`) and all non-admin callers.
    As a scoped local-auth exception, active full administrators holding **both** `users:manage`
    and `roles:manage` may delegate `{samples:unmask, policies:approve, runs:diagnostic_logs}` to
    (and manage/reset passwords/revoke sessions/delete) *other* user accounts without holding those
    permissions themselves; narrow `users:manage`-only roles receive no delegation. Every approver
    provisioning and lifecycle mutation records `high_risk: true` in the `ML-DSA-65`-signed audit
    log, while non-self-escalation and unconditional four-eyes enforcement
    (`author_id != approver_id`) remain strictly enforced.
  - **Bootstrap separation of duties:** `--bootstrap-admin-user` / `--bootstrap-admin-password-file`
    provisions an initial admin (`admin`, `operator`, and `data_steward` roles — without
    `policies:approve` or `samples:unmask`, while the standalone built-in `admin` role also excludes
    `runs:diagnostic_logs`); `--bootstrap-approver-user` / `--bootstrap-approver-password-file`
    provisions an initial `approver` account; `--bootstrap-worker-user` /
    `--bootstrap-worker-password-file` provisions a worker service account with the built-in
    `operator` role (`catalog:read`, `connections:manage`, `pipelines:manage`, `pipelines:dry_run`,
    `runs:execute`, `runs:diagnostic_logs`, and `notifications:manage`) plus the platform-only
    `worker:execute` permission via `mark_service_account` (narrower than the bootstrap admin,
    while granting `/api/worker/*` access) via CLI bootstrap (each user/password-file pair is
    enforced by `clap`).
  - **Last-active-admin protection:** refuses mutations that would leave zero active users holding
    both `users:manage` and `roles:manage`.
  - **Self-lockout protection:** admins cannot deactivate/delete themselves or strip their own
    `users:manage` / `roles:manage` permissions.
  - **Immediate session revocation:** deactivating a user, resetting a password, removing a role,
    shrinking a role's permissions, or adding a `deny` override immediately revokes affected tokens.
  - **Four-eyes enforcement:** a policy version author (`author_id`) can never approve their own
    policy version (`author_id != approver_id`), even if a custom role or override grants both
    `policies:author` and `policies:approve`.
  - **Platform-admin enforcement (`AuthUser::require_platform_admin`):** `crates/unbak-server/src/auth.rs`
    enforces an instance-level platform administrator check (rejecting non-platform-admin callers
    and OAuth2 application tokens) on `GET /api/users`, `GET /api/roles`, and workspace
    administration mutations (`create_workspace`, `update_workspace`, and workspace member/group role
    mutations: `POST /api/workspaces`, `PATCH /api/workspaces/{id}`,
    `PUT`/`DELETE /api/workspaces/{id}/members/{user_id}`, and
    `PUT`/`DELETE /api/workspaces/{id}/groups/{group_id}`), in addition to the global admin routes
    noted below.
- **Real-time WebSocket event stream (`GET /api/events/ws`, ADR 0013):**
  - **Handshake `Origin` validation:** before acquiring any concurrency permit, `ws_events_handler`
    validates present `Origin` headers against `--cors-origin` (`allowed_origins`) and the request
    `Host` header (normalizing case and default ports, supporting IPv6 and TLS-terminating reverse
    proxies across `http`/`https`). Disallowed, duplicate, `null`, malformed, or non-HTTP(S)
    origins are rejected with HTTP `403 Forbidden`; non-browser clients omitting `Origin` remain
    allowed.
  - **In-band `ML-DSA-65` authentication & pre-auth hardening:** clients authenticate on the first
    WebSocket JSON frame within 5 seconds (`WS_AUTH_TIMEOUT`) inside a non-`Clone` `ZeroizingSecret`
    buffer; bearer tokens never appear in URL query strings. Incoming frames/messages are capped at
    `16 KiB` (`WS_MAX_MESSAGE_SIZE` / `WS_MAX_FRAME_SIZE`). Unauthenticated handshakes draw from an
    isolated pre-auth pool (`DEFAULT_MAX_WS_PRE_AUTH_CONNECTIONS = 64`, returning HTTP `429`) and
    promote on authentication to the bounded authenticated pool (`DEFAULT_MAX_WS_CONNECTIONS = 1024`)
    with a per-user cap (`DEFAULT_MAX_WS_CONNECTIONS_PER_USER = 16`). Invalid, revoked, or
    timed-out sessions close with code `4401` (`WS_CLOSE_UNAUTHORIZED`), while connections
    exceeding the authenticated or per-user cap receive a `too_many_requests` error frame and close
    with RFC 6455 code `1013` (`WS_CLOSE_TRY_AGAIN_LATER`).
  - **Deny-by-default workspace isolation & RBAC filtering, continuous re-validation & graceful shutdown:** `EventHub`
    (`tokio::sync::broadcast`) enforces fail-closed workspace isolation before RBAC checks
    (`event.workspace_id == Some(user.workspace_id)` for workspace-scoped events, rejecting
    mismatched `workspace_id` on all other events) and filters all 63 event kinds via
    `can_receive_event(user: &AuthUser, event: &RealtimeEvent)`
    (including `discovery_job_updated`, `probe_job_updated`, `schema_drift_detected`,
    `schema_drift_breaking`, `schema_drift_non_breaking`, `policy_updated`, `policy_archived`,
    `policy_restored`, `pipeline_updated`,
    `pipeline_deleted`, `classification_rule_pack_{created,updated,deleted}`,
    `workspace_created`, `workspace_updated`, `workspace_membership_updated` (gated on
    `user.is_platform_admin`),
    `user_*`, `role_*`, `group_created`, `group_updated`, `group_deleted` (gated on
    `user.is_platform_admin` alongside `users:manage`, `roles:manage`, or `audit:read`),
    `notification_channel_{created,updated,deleted}`, `notification_delivery_recorded` gated on
    `notifications:manage`, and `worker_fleet_updated` broadcast to all authenticated users, carrying typed
    `route_context` deep-link metadata and routing `key_created` / `key_updated` / `key_deleted` /
    `key_rotated` to `"keys"` and `pqc_keys_rotated` to `"security"`), never emits sample values or secrets, performs full `ML-DSA-65` verification on
    initial auth and in-band `Auth` rotations, and re-validates steady-state sessions in O(1) via
    the stored SHA-256 `token_hash` on targeted auth mutations (with `RoleUpdated`/`RoleDeleted`
    scoped to assigned users), `RecvError::Lagged` (before `Resync`), `Ping`, and periodic
    `DEFAULT_WS_AUTH_RECHECK_INTERVAL` (`60 s`) ticks (resetting the recheck timer after each
    successful check or rotation), pushes live `profile_updated` frames on permission expansion,
    pushes immediate `session_revoked` + close `4401` on revocation/expiry/downgrade (or `1011` on
    transient store errors), and observes a `CancellationToken` to close active sockets with
    `1001 Going Away` during graceful shutdown.
- **In-process timezone-aware cron scheduler (`cron`, `scheduler`, `PATCH /api/pipelines/{id}/schedule`):**
  - `POST /api/pipelines`, `PATCH /api/pipelines/{id}`, and `PATCH /api/pipelines/{id}/schedule`
    (`pipelines:manage`) validate standard 5-field cron expressions
    (`minute hour day-of-month month day-of-week`, evaluated in optional IANA `schedule_timezone`
    with UTC fallback when omitted), rejecting malformed or unreachable schedules
    with HTTP `400 Bad Request` and computing `next_run_at`. All three endpoints also accept
    per-pipeline partition retry backoff settings: `retry_max_attempts` (`1..=20`, default `5`),
    `retry_initial_delay_secs` (`1..=3600`, default `10`), `retry_max_delay_secs`
    (`>= retry_initial_delay_secs`, `<= 86_400`, default `300`), and `retry_backoff_multiplier`
    (`1.0..=10.0`, default `2.0`), along with optional per-pipeline execution limits
    (`max_concurrent_partitions` in `1..=1000`, `run_timeout_secs` in `60..=604800`, and
    `partition_timeout_secs` in `30..=86400`, with `partition_timeout_secs <= run_timeout_secs`;
    added in `migrations/0026_pipeline_execution_limits.up.sql`, plus optional per-pipeline
    `memory_limit_bytes` in `1_048_576..=4_294_967_295` added in
    `migrations/0029_pipeline_memory_limit.up.sql`). `POST /api/pipelines` (`CreatePipelineRequest`),
    `PATCH /api/pipelines/{id}` (`UpdatePipelineRequest`), `PATCH /api/pipelines/{id}/schedule`
    (`UpdatePipelineScheduleRequest`), `POST /api/pipelines/{id}/clone` (`ClonePipelineRequest`),
    and v1 `PipelineExport` bundles (`GET /api/pipelines/{id}/export` and
    `POST /api/pipelines/import`) also support multi-schedule `schedules` arrays (up to 10 entries;
    `import_pipeline` strips caller-supplied schedule UUIDs on import). `PATCH /api/pipelines/{id}`
    also accepts optional `drift_policy` updates on `UpdatePipelineRequest` (omitted leaves
    unchanged). Operators can list pipelines with `GET /api/pipelines` (`catalog:read`), fetch a
    single pipeline via `GET /api/pipelines/{id}` (`catalog:read`), and inspect
    aggregate health via `GET /api/pipelines/health-summary` (`catalog:read`), both list and health
    summary supporting
    multi-facet query filters (`connection_id`, `sink_id`, `health_status`, `q`, `schedule_status`,
    and `tag_ids`). Operators can also duplicate existing
    pipelines via `POST /api/pipelines/{id}/clone` (`pipelines:manage`, emitting `pipeline_created`),
    export and import versioned pipeline bundles via `GET /api/pipelines/{id}/export`
    (`catalog:read`, recording a `pipeline.export` audit entry) and `POST /api/pipelines/import`
    (`pipelines:manage`, capped at 1 MiB via `PIPELINE_IMPORT_MAX_BODY_BYTES`, returning HTTP `201`
    + `pipeline_created` in `create` mode or HTTP `200` + `pipeline_updated` in `update` mode),
    pause or resume schedules across multiple pipelines via `POST /api/pipelines/bulk-schedule`
    (`pipelines:manage`, emitting `pipeline_updated`), organize pipelines with reusable tags via
    `GET /api/pipeline-tags` (`catalog:read`) and `POST /api/pipeline-tags`,
    `PATCH /api/pipeline-tags/{id}`, and `DELETE /api/pipeline-tags/{id}` (`pipelines:manage`,
    emitting `pipeline_updated`), inspect chronological run, schedule/config, auto-pause, and
    schema-change history via `GET /api/pipelines/{id}/timeline` (`catalog:read`, with optional
    `event_types` (`run`, `config_schedule`, `auto_pause`, `schema_change`), `from`, `to`, `limit`,
    and `offset` filters), inspect recent sync outcomes via `GET /api/pipelines/{id}/sync-summary`
    (`catalog:read`), inspect, set, or reset incremental table watermarks via
    `GET /api/pipelines/{id}/watermarks` (`catalog:read`),
    `GET /api/pipelines/{id}/watermarks/{schema}/{table}` (`catalog:read`),
    `PUT /api/pipelines/{id}/watermarks/{schema}/{table}` (`pipelines:manage`), and
    `DELETE /api/pipelines/{id}/watermarks/{schema}/{table}` (`pipelines:manage`), and queue
    destination clear-only runs via `POST /api/pipelines/{id}/clear`
    (`runs:execute`, HTTP `201`, accepting an optional `ClearPipelineRequest` with `selected_tables`
    to target a subset of qualified `schema.table` identifiers or omitting it to clear all policy
    tables, emitting `run_started`). Operators can also inspect aggregate run and volume usage
    metrics via `GET /api/usage/summary` (`catalog:read`) and export usage data via
    `GET /api/usage/export` (`catalog:read`).
  - `unbak-server` spawns a background Tokio scheduler loop (`DEFAULT_SCHEDULER_TICK_INTERVAL = 15 s`).
    On each tick, `run_scheduler_tick` calls `reap_expired_pending_discovery_jobs` to fail unleased
    `pending` discovery jobs older than `DISCOVERY_JOB_PENDING_TTL_SECS` (`300` seconds) and
    publishes `discovery_job_updated` warning events. It then evaluates due pipelines via
    `MetadataStore::evaluate_scheduled_pipelines`, enforces approved-policy governance, schema drift
    gates (`drift_policy`), and single-active-run overlap protection (`planned`, `running`,
    `committing`, `post_job`), writes `ML-DSA-65`-signed audit entries for both scheduled starts and skipped
    ticks (`active_run_overlap`, `policy_not_approved`, `schema_drift_blocked`,
    `freshness_check_timed_out`, `freshness_check_failed`, `freshness_check_cancelled`,
    `discovery_queue_full`), broadcasts
    `run_started` and `pipeline_updated` events, and stops cleanly when `shutdown_token` cancels.
  - **Pipeline failure warning & auto-pause tracking:** pipelines track consecutive terminal run
    failures via `consecutive_failures`, `first_failure_at`, `failure_warning_sent_at`,
    `auto_disabled_at`, and `auto_disable_reason`, governed by configurable thresholds
    `failure_warning_count`, `failure_warning_window_hours` (default `96` / 4 days),
    `failure_auto_disable_count`, and `failure_auto_disable_window_hours` (default `168` / 7 days).
  - **Dead-letter capture (`DeadLetterPolicy`) & worker-zone routing (`worker_zone`):** pipelines
    accept an opt-in `DeadLetterPolicy` (`mode`: `fail_partition` default or `quarantine_continue`,
    `max_rejected_rows_per_partition` in `1..=1_000_000`, `uri_prefix`, required
    `encryption_key_id` for `quarantine_continue` per ADR 0008, and deny-by-default
    `allowed_columns`) and record value-free `rows_rejected`, `rejection_reasons`, and
    `DeadLetterArtifact` metadata on runs, partitions, and compliance reports
    (`migrations/0035_pipeline_dead_letter_policy.up.sql`). Connections, sinks, pipelines, runs,
    discovery jobs, and probe jobs also accept an optional `worker_zone` tag
    (`normalize_optional_worker_zone`, `migrations/0033_worker_zones.up.sql`) to route leased work
    to matching worker pools.
- **End-to-end NIST Post-Quantum Cryptography:**
  - `GET /api/crypto/pqc-keys` publishes active `ML-KEM-768` and `ML-DSA-65` public keys (plus
    retired verifying keys); `POST /api/crypto/pqc-keys/rotate` (`keys:manage` and
    `user.require_platform_admin()`) rotates keys cleanly
    and invalidates all pending KEM challenges on `rotate_kem`.
  - `POST /api/crypto/pqc-challenge` (public, capped at `PQC_CHALLENGE_MAX_BODY_BYTES` and
    `DEFAULT_PQC_CHALLENGE_CONCURRENCY_LIMIT`) issues a stateless, HMAC-SHA256-authenticated
    base64url challenge token (`nonce || expires_at || key_id || tag`) scoped to the active
    `ML-KEM-768` `key_id` with a 60-second TTL, storing zero server-side state for unredeemed
    challenges and recording consumed nonces (`MAX_CONSUMED_PQC_CHALLENGES = 8,192`) only after
    ML-KEM-768 decapsulation succeeds (with a monotonic eviction watermark so capacity-evicted
    unexpired nonces can never be replayed). Rotating `ML-KEM-768` rotates the ephemeral challenge
    MAC key, clears consumed nonces, and resets the eviction watermark so all pre-rotation
    challenges are immediately invalidated.
  - `POST /api/auth/login`, `POST /api/auth/change-password`,
    `POST /api/invitations/{token}/accept`, `POST /api/auth/password-reset/{token}/confirm`,
    `POST /api/auth/signup`, `POST /api/users`, `POST /api/users/{id}/reset-password`,
    `POST /api/keys` (`pqc_encrypted_secret`), and
    `PATCH /api/keys/{id}` (`pqc_encrypted_secret`) require `PqcEncryptedEnvelope.challenge` and
    bind it into AAD as `<op>:<principal>:<challenge>` (`auth.login:<username>:<challenge>`,
    `auth.change-password.current:<user_id>:<challenge>`,
    `auth.change-password.new:<user_id>:<challenge>`,
    `auth.invite.accept:<invitation_id>:<challenge>`,
    `auth.password-reset.confirm:<reset_id>:<challenge>`,
    `auth.signup:<username>:<challenge>`,
    `users.create:<username>:<challenge>`,
    `users.reset-password:<user_id>:<challenge>`, `keys.create:<name>:<purpose>:<challenge>`,
    `keys.update:<secret_id>:<purpose>:<challenge>`). Each
    challenge is atomically consumed on first use and validated against a bounded envelope replay
    cache (`SHA-256` length-prefixed digest of `(key_id, kem_ciphertext, nonce)`, 600-second TTL,
    max 8,192 entries) managed behind a dedicated mutex decoupled from the global store `RwLock`,
    with `ML-KEM-768 + HKDF-SHA256 + AES-256-GCM` decapsulation offloaded to `spawn_blocking` after
    locks are released.
  - Bearer tokens (`unbak_pqt_...`) are signed with FIPS 204 `ML-DSA-65` and use hash-before-PQC
    verification: the O(1) SHA-256 lookup in `api_tokens` and `profile.active` check run before
    offloaded (`spawn_blocking`) `ML-DSA-65` signature verification and subject-UID binding,
    preventing unauthenticated CPU amplification and store read-lock contention.
  - **Self-service personal API tokens (`GET /api/auth/tokens`, `POST /api/auth/tokens`, `DELETE /api/auth/tokens/{id}`):**
    require an interactive login session (unlike `GET /api/auth/me`, which still accepts bearer
    personal API tokens); requests authenticated with a bearer personal API token receive HTTP
    `403 Forbidden` via `AuthUser::require_interactive_session`. An interactive user may mint up to
    25 active named `ML-DSA-65` tokens with bounded preset lifetimes (`7`, `30`, `90`, `180`, or
    `365` days), returned in cleartext once on creation.
    `POST /api/auth/tokens` accepts optional immutable `scopes` (`Option<Vec<Permission>>`),
    validated by `validate_api_token_scopes` (rejecting empty lists or any permission not held by
    the caller and deduplicating into canonical order; omitting `scopes` / `None` preserves legacy
    full live-permission inheritance). On every request, `InMemoryStore::authenticate_token`
    intersects `scopes` with the owner's live effective RBAC permissions and performs best-effort
    `last_used_at` updates (exposed on `ApiTokenSummary`) throttled by
    `API_TOKEN_LAST_USED_THROTTLE_SECS` (`300` seconds). Personal tokens record signed
    `auth.token.create` and `auth.token.revoke` audit entries (never logging secrets), support
    isolated single-token revocation (closing matching WebSocket sessions with `4401` while
    preserving browser sessions), and are immediately revoked alongside browser sessions on admin
    `revoke-sessions`, password reset, deactivation, or permission reduction.
  - **Self-service interactive session management (`GET /api/auth/sessions`, `DELETE /api/auth/sessions/{id}`, `POST /api/auth/logout-all`) & password change (`POST /api/auth/change-password`):**
    require an interactive login session and reject bearer personal API tokens with HTTP
    `403 Forbidden` via `AuthUser::require_interactive_session`. `POST /api/auth/change-password`
    additionally rejects non-service accounts with HTTP `403 Forbidden` when `require_sso_auth` is
    enabled. `GET /api/auth/sessions` lists the
    caller's active interactive login sessions (flagging the current session),
    `DELETE /api/auth/sessions/{id}` revokes a single interactive session (recording
    `auth.session_revoked`), and `POST /api/auth/logout-all` revokes all other active interactive
    sessions while preserving the current session and personal API tokens (recording
    `auth.sessions_revoked_other`); both revocation routes broadcast `UserSessionsRevoked`
    realtime events.
  - **User invitations & self-service password resets:**
    - `GET /api/users/invitations` (`users:manage` and `user.require_platform_admin()`),
      `POST /api/users/invitations` (`users:manage`, HTTP `201`),
      `POST /api/users/invitations/{id}/resend` (`users:manage`), and
      `POST /api/users/invitations/{id}/revoke` (`users:manage`) manage pending user invitations
      (emitting `user_updated`). Creation and resend check `is_sso_required` (returning HTTP
      `403 Forbidden` when SSO-only mode is active), attempt transactional delivery via
      `send_transactional_email` over workspace SMTP (`email_sent` / `email_failed`), and fall back
      to `manual_link` delivery with the one-time invite path/URL when workspace SMTP is
      unconfigured.
    - Public `GET /api/invitations/{token}` and `POST /api/invitations/{token}/accept` enforce
      `is_sso_required` (returning HTTP `403 Forbidden` when SSO-only mode is active) and validate
      and redeem invitation tokens (returning a `LoginResponse` and emitting `user_created`); accept
      binds the PQC-encrypted password to AAD `auth.invite.accept:<invitation_id>:<challenge>`,
      hashes it through `Argon2Limiter`, and is gated by `login_semaphore` (HTTP `429` when
      saturated).
    - Public `GET /api/auth/password-reset/status`, `POST /api/auth/password-reset/request`,
      `GET /api/auth/password-reset/{token}`, and `POST /api/auth/password-reset/{token}/confirm`
      implement self-service password resets and check `is_sso_required`:
      `GET /api/auth/password-reset/status` reports `smtp_configured: false` when SSO-only mode is
      active (otherwise reporting whether workspace SMTP is configured);
      `POST /api/auth/password-reset/request`, `GET /api/auth/password-reset/{token}`, and
      `POST /api/auth/password-reset/{token}/confirm` return HTTP `403 Forbidden` when
      `is_sso_required` is true. When local resets are permitted,
      `POST /api/auth/password-reset/request` returns
      `accepted: false` (`smtp_configured: false`) when workspace SMTP is unconfigured and otherwise
      dispatches a 1-hour reset link via `send_transactional_email` without exposing account
      existence; `POST /api/auth/password-reset/{token}/confirm` binds the new PQC-encrypted
      password to AAD `auth.password-reset.confirm:<reset_id>:<challenge>`, hashes it through
      `Argon2Limiter`, and is gated by `login_semaphore` (HTTP `429` when saturated).
    - All six public invitation and password-reset routes share the `LOGIN_MAX_BODY_BYTES`
      (`16 KiB`) body cap and `DEFAULT_LOGIN_REQUEST_TIMEOUT` (`10 s`) timeout with
      `POST /api/auth/login`.
    - Canonical absolute console links in transactional invitation and password-reset emails are
      configured via `--public-url` (falling back to `UNBAK_PUBLIC_URL` when omitted, with blank
      `UNBAK_PUBLIC_URL` treated as unset). `unbak-server` validates `--public-url` /
      `UNBAK_PUBLIC_URL` fail-closed at startup, requiring an `http://` or `https://` origin
      without path, query, fragment, userinfo, whitespace, or control characters.
  - **OpenID Connect (OIDC) SSO (`crates/unbak-server/src/oidc.rs`):**
    - Registers `/api/auth/oidc/status` (`GET`, public), `/api/auth/oidc/authorize` (`GET`,
      public), `/api/auth/oidc/callback` (`GET`, public), `/api/auth/oidc/exchange` (`POST`,
      public), and `/api/auth/oidc/config` (`GET`, requires `users:manage` and
      `user.require_platform_admin()`), all sharing the
      `LOGIN_MAX_BODY_BYTES` (`16 KiB`) body cap and `DEFAULT_LOGIN_REQUEST_TIMEOUT` (`10 s`)
      timeout.
    - Implements PKCE (`S256`), `state`/`nonce`/`unbak_oidc_tx` cookie CSRF verification,
      JWKS-backed ID token signature validation, single-use callback exchange codes, automatic
      IdP group-to-RBAC role synchronization, and typed OIDC error redirects via
      `build_oidc_error_redirect` (redirecting to `/auth/oidc/callback` with a typed `OidcErrorCode`
      `error_code` query parameter and `Cache-Control: no-store`). `UserProfile` exposes account
      provenance via `auth_source` (`local` or `oidc`, alongside optional `sso_issuer`).
    - Configured via `UNBAK_OIDC_*` environment variables at startup (`UNBAK_OIDC_ENABLED`,
      `UNBAK_OIDC_ISSUER_URL`, `UNBAK_OIDC_CLIENT_ID`, `UNBAK_OIDC_CLIENT_SECRET`,
      `UNBAK_OIDC_REDIRECT_URL`, `UNBAK_OIDC_SCOPES`, `UNBAK_OIDC_GROUPS_CLAIM`,
      `UNBAK_OIDC_ROLE_MAPPING_JSON`, `UNBAK_OIDC_COOKIE_SECURE`,
      `UNBAK_OIDC_SESSION_TTL_HOURS`, and `UNBAK_OIDC_REQUIRE_SSO_AUTH`).
  - **Opt-in self-service signup (`GET /api/auth/signup/status`, `POST /api/auth/signup`, `GET`/`PUT /api/settings/signup`):**
    - Disabled by default; public `GET /api/auth/signup/status` reports whether self-service
      registration is currently enabled (automatically returning `enabled: false` when
      `UNBAK_OIDC_REQUIRE_SSO_AUTH` is active), while `POST /api/auth/signup` enforces
      `is_sso_required` (returning HTTP `403 Forbidden` when SSO-only mode is active) and registers
      accounts with a PQC-encrypted password bound to AAD `auth.signup:<username>:<challenge>`.
    - Administrators with `users:manage` and `user.require_platform_admin()` inspect and update
      workspace signup policy via `GET /api/settings/signup` and `PUT /api/settings/signup`, which
      return `WorkspaceSignupSettings` including `overridden_by_sso` to indicate when
      `require_sso_auth` currently overrides and blocks self-service signup.
    - Startup defaults can be configured with `--signup-enabled` (`UNBAK_SIGNUP_ENABLED`),
      repeatable `--signup-allowed-domain` (`UNBAK_SIGNUP_ALLOWED_EMAIL_DOMAINS`, comma-separated),
      and `--signup-default-role` (`UNBAK_SIGNUP_DEFAULT_ROLE`, defaulting to `viewer`).
  - **Workspace OAuth2 applications (`POST /api/auth/oauth/token`, `/api/auth/applications*`):**
    - Public `POST /api/auth/oauth/token` exchanges `client_credentials` (accepting RFC 6749
      `application/x-www-form-urlencoded` or `application/json`, sharing `LOGIN_MAX_BODY_BYTES` and
      `DEFAULT_LOGIN_REQUEST_TIMEOUT`) for short-lived `ML-DSA-65`-signed machine bearer tokens
      linked via `api_tokens.oauth_application_id` (`migrations/0036_oauth_applications.up.sql`).
    - Interactive administrators holding `users:manage` manage workspace applications via
      `GET`/`POST /api/auth/applications`, `PATCH`/`DELETE /api/auth/applications/{id}`, and
      `POST /api/auth/applications/{id}/rotate-secret` (all enforcing
      `AuthUser::require_interactive_session`, with `GET /api/auth/applications` additionally
      enforcing `user.require_platform_admin()`).
    - Because OAuth2 applications are non-human machine principals,
      `is_oauth_application_allowed_permission` (`crates/unbak-server/src/auth.rs`) unconditionally
      forbids granting `users:manage`, `roles:manage`, `samples:unmask`, or `worker:execute` to any
      application.
  - **Native user groups (`/api/groups*`):**
    - `GET`/`POST /api/groups`, `GET`/`PATCH`/`DELETE /api/groups/{id}`,
      `POST /api/groups/{id}/members`, `DELETE /api/groups/{id}/members/{user_id}`, and
      `PUT /api/groups/{id}/roles` (`migrations/0037_user_groups.up.sql`) manage native user groups
      with optional OIDC `external_claim` bindings and RBAC role inheritance
      (`resolve_effective_permissions_with_groups` unions direct and group-inherited roles before
      applying per-user overrides). Reading groups (`GET /api/groups`, `GET /api/groups/{id}`)
      requires `user.require_platform_admin()` alongside `users:manage` or `roles:manage`;
      creating/updating metadata or memberships requires `users:manage`, while binding or updating
      group roles requires `roles:manage`. Group mutations broadcast `group_created`,
      `group_updated`, and `group_deleted` realtime events (gated on `user.is_platform_admin`
      alongside `users:manage`, `roles:manage`, or `audit:read`).
  - **SCIM 2.0 directory provisioning (`/api/scim/*`, `/scim/v2/*`):**
    - Admin management routes (`migrations/0038_scim_provisioning.up.sql`):
      `GET /api/scim/tokens` (`users:manage` and `user.require_platform_admin()`),
      `POST /api/scim/tokens` and `DELETE /api/scim/tokens/{id}` (`users:manage` + `roles:manage`),
      `GET /api/scim/groups` (`users:manage` and `user.require_platform_admin()`),
      `PUT /api/scim/groups/{id}/mapping` (`users:manage`), and `GET /api/scim/activity`
      (`users:manage` and `user.require_platform_admin()`).
    - RFC 7643 / RFC 7644 protocol routes mounted by `scim::build_scim_router()`
      (`crates/unbak-server/src/scim.rs`): `GET /scim/v2/ServiceProviderConfig`,
      `GET /scim/v2/ResourceTypes`, `GET /scim/v2/Schemas`, `GET`/`POST /scim/v2/Users`,
      `GET`/`PUT`/`PATCH`/`DELETE /scim/v2/Users/{id}`, `GET`/`POST /scim/v2/Groups`, and
      `GET`/`PUT`/`PATCH`/`DELETE /scim/v2/Groups/{id}`.
    - Accounts provisioned via SCIM 2.0 are tracked with `ProvisioningSource::Scim` (`local`,
      `oidc`, or `scim` in `crates/unbak-server/src/models.rs`) and `scim_external_id`.
- **Bounded Argon2id concurrency, login load shedding & HTTP timeouts:**
  - Simultaneous Argon2id hashing and verification tasks are bounded per server instance via
    `Argon2Limiter` (default cap `min(available_parallelism, 4).max(1)`), keeping `OwnedSemaphorePermit`
    inside `spawn_blocking` so cancelled requests cannot leak capacity before Argon2id frees its
    19 MiB buffer.
  - Unauthenticated `POST /api/auth/login` requests cap request bodies at `16 KiB`
    (`LOGIN_MAX_BODY_BYTES`, returning HTTP `413 Payload Too Large` without consuming a permit),
    enforce a `10 s` request timeout (`DEFAULT_LOGIN_REQUEST_TIMEOUT`, returning HTTP `408 Request Timeout`),
    and acquire the fail-fast login concurrency permit (defaulting to 1 permit below the Argon2id
    cap when cap > 1) only *after* `Json<LoginRequest>` body extraction completes — preventing slow
    or partial request bodies from starving legitimate logins while still shedding concurrent active
    Argon2id bursts with HTTP `429 Too Many Requests` (`code: "too_many_requests"` and
    `Retry-After: 1`) without exposing user existence.
  - All other REST routes enforce a `30 s` request timeout (`DEFAULT_HTTP_REQUEST_TIMEOUT`), while
    `GET /api/events/ws` is explicitly excluded from the HTTP request timeout layer so long-lived
    WebSocket streams are not terminated.
  - The `unbak-server` binary configures Hyper HTTP/1 connections with a `10 s` header read timeout
    (`DEFAULT_HTTP1_HEADER_READ_TIMEOUT`) and `.with_upgrades()` so stalled unauthenticated TCP
    connections are closed cleanly without breaking WebSocket upgrades.
  - Authenticated admin password mutations (`POST /api/users`, `POST /api/users/{id}/reset-password`)
    wait asynchronously for an Argon2id permit with reserved headroom so unauthenticated login bursts
    cannot starve administrative operations, `/healthz`, or worker lease endpoints.
- **Lower-environment & policy validation:** `validate_policy_definition_with_lookup`,
  `is_lower_env_action_forbidden`, `is_lower_env_action_forbidden_with_params`, and
  `PolicyCompiler::compile_preview` (used by `POST /api/policies/{id}/preview`) require every
  selected column in a `lower-env` policy to carry a classification, treat reviewed catalog
  classifications as authoritative (rejecting conflicting caller-supplied labels), and
  unconditionally forbid `keep`, `cast`, `generalize`, `find_and_replace`, `event_timestamps`, and
  `noise` on `phi.direct` and `free_text_possible_phi` columns — while allowing `categorical` on
  `phi.direct` and `free_text_possible_phi` only when `differential_privacy` is `true` with
  `dp_min_category_count >= 15` and `dp_epsilon <= 2.0` (and `continuous` only when
  `differential_privacy` is `true` with `epsilon <= 2.0`, `min_partition_size >= 25`, and explicit
  finite `min < max` clip bounds), as well as
  forbidding `redact` with `keep_last > 4` (`MAX_LOWER_ENV_PHI_DIRECT_KEEP_LAST`) on `phi.direct`
  and `free_text_possible_phi` columns directly, inside `json_mask`/`xml_mask`/`html_mask`
  `path_rules`, inside `csv_mask` `index_rules`/`default_rule`, and inside `regex_mask` capture
  groups — and unconditionally forbid `keep`, `cast`, `redact`, `generalize`, `find_and_replace`,
  `categorical`, `continuous`, `event_timestamps`, and `noise` on `secret` columns, both on base
  column rules and in row-rule `column_overrides`. Policy validation also enforces
  `json_mask` / `xml_mask` / `html_mask` / `csv_mask` `path_rules`/`index_rules` and
  `on_parse_error` bounds (including lower-env restrictions and validating `transform_params`
  inside row-rule overrides, rejecting missing/invalid configs), intra-table `fake` `link_group` consistency (matching `key_name` and effective
  `entity_type`), and subsetting `virtual_foreign_keys` integrity (unique edge names, selected
  child/parent tables, and equal-length non-empty column lists).
- **Stateless column transform previews (`POST /api/policies/{id}/preview`):** executes real
  `unbak-deid` transforms (`tokenize_array`, `integer_key_array`, `date_shift_array`,
  `fake_array_with_options`, `redact_array`, `generalize_array`, `null_array`, `cast_array`,
  `mask_semi_structured_array` for `json_mask`/`xml_mask`/`html_mask`, `mask_csv_array` for
  `csv_mask`, `character_scramble_array`, `character_substitution_array`, `regex_mask_array`,
  `find_and_replace_array`, `noise_array`, `constant_array`, `categorical_array`,
  `categorical_array_partitioned`, `continuous_arrays_partitioned`, `custom_categorical_array`,
  `sequential_integer_array`, `random_number_array`, `random_boolean_array`,
  `random_timestamp_array`, `event_timestamps_sequence_arrays`, `geo_pair_arrays`,
  `evaluate_template_row`, `evaluate_algebraic_preview_row`, and element-wise `array_map` for
  `ColumnRule::ArrayMap`, while emitting a warning and omitting output for `cross_table_sum`, which
  aggregates child rows at pipeline execution time) on `tokio::task::spawn_blocking` with
  deterministic ephemeral keys derived via `unbak-keys` (never touching production key material) over
  cached `masked_samples` (capped at 10 values per column, 64 columns per request, 128 KiB request
  body, and deterministic type-matched synthetic fallback when a column has no suggestion). Cached
  table rows are masked fail-closed for non-`Public` or unclassified columns via
  `mask_table_rows_for_classifications` on discovery ingest (and on masked preview reads) and
  re-masked in place via `mask_cached_cell_if_needed` when a classification review marks a column
  non-`Public`. Enforces cross-connection snapshot ownership
  (`snapshot.connection_id == policy.connection_id`), requires `samples:view_masked` plus
  `policies:author` or `policies:approve`; opt-in unmasked previews additionally require
  `samples:unmask` and a bounded non-empty business reason, wrap cached samples in
  `Sensitive<Zeroizing<Vec<String>>>`, validate requests and collect accessed columns via
  `collect_preview_accessed_columns` (covering targeted preview columns, `row_filter`, parseable
  row-rule `exclude_when` / `when` predicates, and `entity_key_column`) before preview store lookup
  so unmasked table-row reads project and record every accessed column in the
  `sample.preview_unmasked` audit event (metadata only), and never broadcast sample values over
  real-time events.
- **Policy privacy summary (`POST /api/policies/{id}/privacy-summary`):** requires `catalog:read`
  (request body capped at `PRIVACY_SUMMARY_MAX_BODY_BYTES`) and computes a metadata-only
  `PolicyPrivacySummaryResponse` summarizing classification coverage and de-identification posture
  for a policy; tables in `TableMode::Truncate` or `TableMode::PreserveDestination` emit zero
  source rows and stay excluded from At-Risk counts.
- **Policy subset estimation (`POST /api/policies/{id}/subset-estimate`):** requires `catalog:read`
  (request body capped at `SUBSET_ESTIMATE_MAX_BODY_BYTES`) and offloads metadata-only FK-graph
  row/byte estimation (accepting finite decimal `sample_percent` values from `0.01` to `100.0`) to
  `tokio::task::spawn_blocking`, returning `PolicySubsetEstimateResponse`.
- **Reusable transform presets (`/api/transform-presets`, `/api/transform-presets/{id}`):**
  `GET /api/transform-presets` (`catalog:read`) lists reusable transform presets;
  `GET /api/transform-presets/usage` (`catalog:read`, with optional `?include_occurrences` and
  `?preset_id` query parameters) reports baseline and override usage across active policies;
  `GET /api/transform-presets/export` (`catalog:read`, with optional comma-separated `?ids`) exports
  custom workspace presets as portable JSON; `POST /api/transform-presets/import` (`policies:author`,
  capped at `TRANSFORM_PRESET_IMPORT_MAX_BODY_BYTES` = `1 MiB` and
  `MAX_TRANSFORM_PRESET_IMPORT_JSON_DEPTH` = `32`) imports preset bundles;
  `POST /api/transform-presets/{id}/propagate` (`policies:author`) propagates preset updates to
  policy drafts while preserving existing column `consistent_with` bindings
  (`apply_preset_params_preserving_consistent_with`); and `POST /api/transform-presets`,
  `PATCH /api/transform-presets/{id}`, and `DELETE /api/transform-presets/{id}` (`policies:author`)
  create, update, and delete presets and emit realtime events. Presets and column rules carry typed
  `TransformParams` fields scoped by transform action: `redact` (`mask_char`, `keep_last`),
  `character_scramble` (`preserve_case`, `consistent`, `consistent_with`),
  `character_substitution` (`preserve_case`), `tokenize` (`format_preserving`), `integer_key`
  (`min_int`, `max_int`), `fake` (`kind`, `link_group`, `consistent_with`), `date_shift` (`max_days`,
  `generalize_over_89`, `consistent_with`), `generalize` (`mode`), `cast` (`target_type`),
  `json_mask` / `xml_mask` / `html_mask` (`path_rules`, `on_parse_error`), `csv_mask` (`delimiter`,
  `quote_char`, `preserve_quotes`, `index_rules`, `default_rule`, `on_parse_error`), `regex_mask`
  (`regex_rules`, `replace_all`, `on_no_match`), `find_and_replace` (`find`, `replace`,
  `use_regex`), `noise` (`noise_mode`, `scale`, `min`, `max`, `preserve_nulls`, `consistent`,
  `consistent_with`), `constant` (`value`, `preserve_nulls`), `categorical` (`max_categories`,
  `partition_by`, `max_partitions`, `differential_privacy`, `dp_epsilon`, `dp_min_category_count`,
  `consistent`, `consistent_with`), `continuous` (`link_group`, `partition_by`, `max_partitions`,
  `min`, `max`, `differential_privacy`, `epsilon`, `min_partition_size`, `preserve_nulls`,
  `consistent`, `consistent_with`), `custom_categorical` (`values`, `consistent`,
  `consistent_with`), `sequential_integer` (`start`, `step`, `preserve_nulls`), `random_number`
  (`min`, `max`, `preserve_nulls`, `consistent`, `consistent_with`), `random_boolean`
  (`percent_true`, `preserve_nulls`, `consistent`, `consistent_with`), `random_timestamp`
  (`start_timestamp`, `end_timestamp`, `preserve_nulls`, `consistent`, `consistent_with`),
  `event_timestamps` (`sequence_group`, `sequence_order`, `preserve_nulls`, `consistent`,
  `consistent_with`), `geo` (`role`, `geo_group`, `grid_size_km`, `min_cell_count`,
  `preserve_nulls`, `consistent`, `consistent_with`), `template` (`template`, `preserve_nulls`,
  `on_null_reference`), `algebraic` (`expression`,
  `algebraic_on_null`, `on_divide_by_zero`), `cross_table_sum` (`child_table`, `child_column`,
  `child_key_columns`, `parent_key_columns`, `foreign_key_name`, `on_empty_group`), and `array_map`
  (`ColumnAction::ArrayMap` — the 33rd action in `ColumnAction::ALL`, applying an inner element
  transform with `preserve_null_elements` and element-error fallback over 1D `LogicalType::List` columns).
  Workspace transform presets reject table-scoped
  `consistent_with` bindings (`validate_custom_transform_preset`).
- **Schema-change summary & draft preview (`GET /api/schema-changes/summary`, `POST /api/schema-changes/preview-draft`):**
  `GET /api/schema-changes/summary` (`catalog:read`, with optional `connection_id` filter) returns
  `SchemaChangesSummary` counts (`unresolved_count`, `unresolved_breaking_count`) for lightweight
  drift badges. `POST /api/schema-changes/preview-draft` requires `policies:author` and returns
  authoritative `DriftPreviewRow` entries (resolved catalog classifications, server-computed
  default actions, forbidden lower-env actions, and existing policy rules) for selected schema
  changes against a target policy before staging them via `POST /api/schema-changes/apply-to-draft`.
- **Policy-binding validation:** `validate_policy_bindings` requires pipeline `connection_id`,
  `sink_id`, and `target_mode` to match the bound policy.
- **Lineage edge deduplication:** lineage edges are deduplicated per run on
  `(run_id, source_table, source_column, rule, dest_table, dest_column)` via
  `insert_lineage_edge_if_absent` (keyed by `LineageEdgeKey`) in `InMemoryStore`, matching the
  unique index defined in `migrations/0004_lineage_edges_unique_index.up.sql`.
- **Immutable policy versions:** once approved, policy versions cannot be mutated.
  - `GET /api/policies/{id}` (`catalog:read`) fetches a single policy by ID.
  - **Parent-child policy inheritance (`migrations/0034_policy_inheritance.up.sql`):**
    `GET /api/policies/{id}/inheritance` (`catalog:read`) reports parent-child inheritance status
    and drift; `POST /api/policies/{id}/sync-parent` (`policies:author`, HTTP `201`) creates a new
    child draft synced against the latest approved parent version (emitting
    `policy_version_created`); and `POST /api/policies/{id}/detach` (`policies:author`) detaches a
    child policy into a standalone policy (emitting `policy_updated`).
  - `GET /api/policies/{id}/versions` (`catalog:read`) lists versions for a policy ordered by
    `version DESC` as `PolicyVersionSummary` records, with an optional `state` filter (`draft`,
    `in_review`, `approved`, `retired`, `rejected`) and `include_definition=false` (default `true`)
    to omit `definition` from JSON when callers only need version metadata.
  - `GET /api/approvals/queue` (`catalog:read`) returns server-aggregated `ApprovalQueueEntry`
    records (`policy`, `current`, and optional `previous` `PolicyExportSummary` bundles) under a
    single read lock, supporting `show_all`, repeatable `include_policy_id`, `version_id`
    deep-link resolution, `include_definitions` (default `true`, matching `PolicyExport` JSON
    output; when `false`, omits `version.definition` and populates `table_count`), `limit`, and
    `offset`.
- **Append-only PQC-signed hash-chained audit log:** every mutating endpoint appends a SHA-256
  hash-chained entry (`AuditEntry`, recording `workspace_id` added in
  `migrations/0040_workspaces.up.sql`, `status` (`succeeded` or `failed`), and optional sanitized
  `error_message` added in `migrations/0028_audit_log_status_and_error.up.sql`, hashed under the
  `AUDIT_DOMAIN_V3` (`unbak:audit:v3\0`) canonical hash domain committing `workspace_id`, `status`,
  and `error_message`) with a detached FIPS 204 `ML-DSA-65` signature verifiable via
  [`audit::verify_chain_segment_with_pqc_decoded`] and `GET /api/audit/verify`.
  - `GET /api/audit` supports pagination (`limit` default `100` / max `500`, `offset` default `0`,
    returning `total`, `limit`, `offset`, and `has_more`), `order` sorting (`AuditSortOrder`: `Asc`
    oldest-first default or `Desc` newest-first), optional server-side filters
    (`actor_id`, `actor_role`, `action` prefix, `status` (`succeeded` or `failed`),
    `resource_kind`, `resource_id`, `from`, `to`), and incremental
    verified-prefix checkpointing so repeated reads verify only newly appended entries while
    preserving global SHA-256 + `ML-DSA-65` chain status across filtered views. `GET /api/audit/verify`
    always performs full-chain verification.
  - `GET /api/audit/export` (`audit:read`) downloads filtered entries as formula-neutralized RFC 4180
    CSV or compact JSON capped at `MAX_AUDIT_EXPORT_LIMIT` (`10,000` rows) and `MAX_AUDIT_EXPORT_BYTES`
    (`16 MiB`, signaling truncation via `X-Audit-Export-Truncated: true`), records an `audit.export`
    audit entry, and is guarded by a bounded concurrency semaphore returning HTTP `429 Too Many Requests`
    (`Retry-After: 1`) when saturated.
  - Concurrent cryptographic verifications on `GET /api/audit` (unverified suffix) and
    `GET /api/audit/verify` run off-lock on `tokio::task::spawn_blocking` behind a bounded
    concurrency semaphore and return HTTP `429 Too Many Requests` (`code: "too_many_requests"`)
    when saturated.
- **Secrets (ADR 0008):** envelope-encrypted ciphertext + wrapped DEK only (`EnvelopeCipher`
  under `UNBAK_KEK_FILE` when configured); `unbak-server` initializes the store via
  `InMemoryStore::try_from_env()` and fails closed on startup if `UNBAK_KEK_FILE` cannot be read,
  fails strict Unix permission validation, or contains invalid key material (falling back to an
  ephemeral in-memory KEK provider only when `UNBAK_KEK_FILE` is unset or empty). Browser-uploaded
  secrets arrive sealed to the server's `ML-KEM-768` public key (`pqc_encrypted_secret`), are
  unwrapped into zeroizing buffers, and are re-encrypted under a fresh 256-bit DEK wrapped by the
  KEK. Plaintext is never returned, logged, or persisted in the metadata store.
  - `InMemoryStore::try_from_env()` also initializes `ExternalSecretStoreRegistry::from_env()` from
    `unbak-keys` so secrets backed by external secret stores (AWS Secrets Manager, Google Cloud
    Secret Manager, Azure Key Vault, and HashiCorp Vault) can be registered and validated via
    `POST /api/keys/validate-external-ref` without persisting credential ciphertext in the metadata
    store.
  - `GET /api/keys/metadata` (`keys:read` or `keys:manage`) returns `KeyMetadataResponse`
    (`{ active_kek_id, external_backends }`, where `external_backends: Vec<ExternalBackendHealth>`
    reports non-sensitive configuration and health status for supported external secret store
    backends) so clients can discover the server's active KEK identifier and external backend health
    without ever exposing raw key bytes.
  - `GET /api/keys/{id}` (`keys:read`) fetches a single secret metadata record (`SecretRef`) by ID.
  - `POST /api/keys` (`keys:manage`) treats `CreateSecretRequest.kek_id` as optional: when omitted,
    `null`, or blank, the server defaults to its active KEK ID.
  - `PATCH /api/keys/{id}` (`keys:manage`) updates logical secret metadata, re-wraps under a target
    KEK, or replaces user-supplied secret material sealed with `ML-KEM-768` (`pqc_encrypted_secret`,
    AAD `keys.update:<secret_id>:<purpose>:<challenge>`) and broadcasts `key_updated`;
    `DELETE /api/keys/{id}` (`keys:manage`) deletes unreferenced secrets and broadcasts
    `key_deleted`.
  - `GET /api/connections/credential-keys` (`connections:manage` or `keys:read`) lists only
    connector-selectable secrets (`is_selectable_connector_secret_purpose`: primary credentials in
    `ALLOWED_CREDENTIAL_SECRET_PURPOSES`, SSH tunnel keys in `ALLOWED_SSH_TUNNEL_SECRET_PURPOSES`,
    and mTLS client certificates in `ALLOWED_TLS_CLIENT_SECRET_PURPOSES`) so operators can bind
    connector credentials without full `keys:read` visibility into de-identification or signing
    keys.
- **Distributed runs (ADR 0010):** atomic partition lease acquisition (matching Postgres
  `FOR UPDATE SKIP LOCKED`), heartbeat renewal, expired-lease reclaim, exponential retry backoff,
  and idempotent completion. Each `RunPartition` tracks `next_attempt_at` to gate backoff lease
  eligibility on transient failures, along with `started_at` (first lease timestamp) and
  `finished_at` (completion or terminal failure timestamp) for per-partition execution timing.
  - `POST /api/worker/work/lease` (`worker:execute`) accepts `LeaseWorkRequest` (`worker_id`,
    optional `run_id`, optional `lease_ttl_secs`, optional `default_memory_limit_bytes`, and
    optional `effective_memory_ceiling_bytes`) and returns tagged `LeasedWork` in strict
    priority order (`probe` > `discovery` > `partition` > `none`), allowing workers to acquire
    probes, discovery jobs, or run partitions in a single poll. Legacy `POST /api/worker/lease`
    (`LeasePartitionRequest`, carrying the same optional `default_memory_limit_bytes` and
    `effective_memory_ceiling_bytes` telemetry fields) remains available as a partition-lease
    fallback for rolling upgrades.
  - `GET /api/runs` (`catalog:read`) lists persisted runs ordered by `started_at DESC, id DESC` with
    optional `pipeline_id`, `status`, `q` (case-insensitive run UUID substring search with optional
    leading `run-` prefix stripping), and inclusive UTC `from`/`to` (`started_at`) filters,
    `include_partitions=false` to omit per-partition rows from list responses (default `true`),
    clamped pagination (`limit` default `50` / max `500`, `offset` default `0`), and pagination
    metadata (`RunListResponse`: `runs`, `total`, `limit`, `offset`, `has_more`).
  - `POST /api/runs/{id}/retry-failed` (`runs:execute`) requeues failed partitions on an existing
    run in place and broadcasts `run_updated`.
  - `POST /api/runs/{id}/partitions/{partition_id}/reset-checkpoint` (`runs:execute`) clears a
    partition's stored checkpoint so the next attempt restarts from the beginning and broadcasts
    `run_updated`.
  - **Post-commit SQL stage (`POST /api/runs/{id}/post-job`, `POST /api/runs/{id}/post-job/results`):**
    pipelines carry optional ordered `Pipeline.post_job_scripts` validated against bounded limits
    (`MAX_POST_JOB_SCRIPTS_PER_PIPELINE` = `32` scripts max, `MAX_POST_JOB_SCRIPT_SQL_BYTES` =
    `64 KiB` SQL body max, timeout `1..=3600` seconds with `DEFAULT_POST_JOB_SCRIPT_TIMEOUT_SECS` =
    `60` seconds) and per-script `PostJobFailurePolicy` (`fail_run` default, or `warn_continue`).
    After `sink.commit` succeeds, workers transition the run into `RunStatus::PostJob` (`post_job`)
    via `POST /api/runs/{id}/post-job` (`runs:execute`, emitting `run_updated`) and record ordered
    per-script execution outcomes via `POST /api/runs/{id}/post-job/results` (`runs:execute`,
    emitting `run_updated` or `run_failed`). `Run.data_committed` records that the destination
    commit succeeded (remaining `true` even if a `fail_run` post-job script later fails, without
    rolling back committed data), and `Run.post_job_results` stores the sanitized per-script
    execution history.
  - **Bounded & dual-tier diagnostic run logs:** `POST /api/worker/partitions/{id}/complete`
    (`CompletePartitionRequest`) and `POST /api/worker/partitions/{id}/fail`
    (`FailPartitionRequest`) accept optional inline `log_entries` (`worker:execute`) to ingest
    value-free, sanitized partition logs during completion and failure, while
    `POST /api/worker/partitions/{id}/logs` (`worker:execute`) handles buffer-capacity overflow and
    cancellation flushes. Operators inspect bounded run logs via `GET /api/runs/{id}/logs`
    (`catalog:read`, supporting `mode`, `partition_id`, `attempt`, `level` (`info`, `warn`,
    `error`), `q`, `cursor`, and `limit` query filters) and download them via
    `GET /api/runs/{id}/logs/download` (`catalog:read`, supporting `mode` and `text` or `jsonl`
    format, capped at `MAX_RUN_LOG_BYTES_PER_RUN`, and signaling truncation via the
    `X-Run-Logs-Truncated` response header). Opt-in dual-tier diagnostic run logs
    (`migrations/0030_diagnostic_run_logs.up.sql` adds `diagnostic_logging`,
    `diagnostic_expires_at`, and `diagnostic_reason` to `runs` and creates `run_diagnostic_logs`
    storing credential-scrubbed payloads under 24-hour TTL AES-256-GCM envelope encryption with the
    workspace KEK) require `runs:diagnostic_logs` both to enable `diagnostic_logging` on
    `POST /api/pipelines/{id}/runs` and to read or download with `mode=diagnostic` on
    `GET /api/runs/{id}/logs` and `GET /api/runs/{id}/logs/download`; `GET /api/runs/{id}/logs`
    with `mode=diagnostic` always returns `Cache-Control: no-store` and records the
    `run.diagnostic_logs.view` audit event only when `diagnostic_enabled` is `true` and
    `diagnostic_expired` is `false`, while diagnostic log downloads record
    `run.diagnostic_logs.download`. Diagnostic log ingestion and cursor-sliced page reads
    (`DiagnosticLogQueryPlan::ReadyPage`) offload batch envelope encryption and decryption
    (`WrapBatch::wrap_all` and `UnwrapBatch::unwrap_all`) to `tokio::task::spawn_blocking`.
  - `RunPartition.error_detail` is sanitized and bounded on persistence via
    [`store::sanitize_error_detail`] (stripping control characters, scrubbing URI userinfo,
    `Bearer`/`Basic` tokens, `unbak_tok_`/`unbak_pqt_` tokens, and credential key-value pairs, and
    capping length to `MAX_ERROR_DETAIL_CHARS` = `512`). Both `RunPartition` and
    `FailPartitionRequest` also carry optional `failure_origin` (`"source"`, `"sink"`, `"policy"`,
    `"worker"`, or `"control_plane"`) to classify where a partition failure originated.
- **Worker-driven asynchronous snapshot discovery queue:** `unbak-server` stays completely
  decoupled from source I/O crates (`source-mssql-bak`, `source-postgres`). Operators enqueue scans
  via `POST /api/connections/{id}/discover` (`connections:manage`, HTTP `202`), monitor progress
  via `GET /api/connections/{id}/discovery-jobs` (`catalog:read`), and cancel active scans via
  `POST /api/connections/{id}/discovery-jobs/{job_id}/cancel` (`connections:manage`). Cancelling a
  `pending` or `leased` job transitions it to `DiscoveryJobStatus::Cancelled` (`cancelled`),
  returns HTTP `200 OK` with the updated job, records a `discovery.cancel` audit entry, and emits a
  `discovery_job_updated` warning event. Unknown IDs return HTTP `404 Not Found`, and terminal jobs
  return HTTP `409 Conflict`; cancelling an expired `pending` job reaps it to `failed` first and
  returns HTTP `409 Conflict`. Unleased `pending` jobs expire to `failed` after
  `DISCOVERY_JOB_PENDING_TTL_SECS` (`300` seconds). Workers primarily lease discovery work via
  `POST /api/worker/work/lease` and report progress via
  `POST /api/worker/discovery/{job_id}/heartbeat`, `POST /api/worker/discovery/{job_id}/complete`,
  and `POST /api/worker/discovery/{job_id}/fail` (`worker:execute`); legacy
  `POST /api/worker/discovery/lease` remains available as a fallback endpoint for rolling
  upgrades. Active-job deduplication prevents concurrent scans for the same connection,
  queued/retained jobs enforce documented caps (`MAX_ACTIVE_DISCOVERY_JOBS`, `MAX_DISCOVERY_JOBS`),
  completion atomically verifies lease ownership and persists the snapshot, catalog, bounded
  `json_schemas` (`Vec<JsonColumnSchemaDto>`, capped via `bound_discovery_json_schemas`),
  masked-only suggestions, and audit event (with idempotent retries), and error details are
  sanitized and
  bounded via [`store::sanitize_error_detail`] (`MAX_ERROR_DETAIL_CHARS` = `512`, scrubbing
  control characters, URI userinfo, `Bearer`/`Basic` tokens, `unbak_tok_`/`unbak_pqt_` tokens,
  and credential key-value pairs).
- **Local `mssql-bak` connection path validation (`--allowed-backup-dir`):** `POST /api/connections`
  and `PATCH /api/connections/{id}` validate `mssql-bak` `config.uri` and `config.path` via
  [`store::validate_connection_config`], rejecting parent-directory traversal (`..`, `%2e%2e`),
  backslashes, NUL/control bytes, malformed `file:` URIs, and unexpected URI schemes (HTTP `422`).
  Relative paths are accepted for resolution inside the worker's backup root; absolute host paths
  are rejected unless `--allowed-backup-dir` is configured on `unbak-server` and the normalized path
  falls strictly inside that prefix. Local discovery fails closed on the worker unless the worker is
  also started with `--allowed-backup-dir`.
- **Connection & sink CRUD and worker-dispatched test probes:**
  - `GET /api/connections/{id}` and `GET /api/sinks/{id}` (`catalog:read`) fetch a single
    connection or sink by ID.
  - `PATCH /api/connections/{id}`, `DELETE /api/connections/{id}`, `PATCH /api/sinks/{id}`, and
    `DELETE /api/sinks/{id}` (`connections:manage`) support double-option `null` clearing for
    optional fields (`secret_id`, `object_store_url`) — except that Apache Iceberg sinks require a
    non-empty `object_store_url` on both `POST /api/sinks` and `PATCH /api/sinks/{id}` — trim
    stored `name`/`kind`, enforce ADR 0008
    inline-credential rejection, and emit audit entries (`connection.update`, `connection.delete`,
    `sink.update`, `sink.delete`) and realtime events (`connection_updated`, `connection_deleted`,
    `sink_updated`, `sink_deleted`). `GET /api/sinks/{id}/policy-tables` (`catalog:read`) returns a
    compact list of `SinkPolicyTablesEntry` records (bound policy ID, version, state, and selected
    source schema/table names) for pipelines targeting a sink. Deletion returns HTTP `409 Conflict` when snapshots, pipelines,
    or policies reference the resource. For `DELETE /api/connections/{id}`, the server also reaps
    expired `pending` discovery jobs, auto-cancels remaining `pending` discovery jobs to
    `cancelled`, and returns HTTP `409 Conflict` only for `leased` discovery jobs. `Connection`
    responses hydrate `Connection.latest_snapshot_id` with the most recently discovered snapshot ID
    for the connection (when present) to support one-hop snapshot selection.
    `GET /api/connections/overview` (`catalog:read`) returns `Vec<ConnectionOverview>` pairing each
    connection with its bounded recent `snapshots` and `discovery_jobs` (controlled via optional
    `snapshot_limit` and `discovery_job_limit` query parameters) alongside `total_snapshot_count`
    and `has_more_snapshots`.
  - **Sample dataset onboarding (`POST /api/onboarding/sample-dataset`, `DELETE /api/onboarding/sample-dataset`):**
    requires `connections:manage` and idempotently seeds or removes the built-in synthetic
    healthcare sample dataset (source connection, target sink, discovered snapshot, 4 catalog
    tables, and 5 masked classification suggestions; also seedable at startup via
    `--seed-sample-dataset`), emitting connection, sink, and snapshot realtime events.
    `DELETE /api/onboarding/sample-dataset` also accepts an optional `?cascade=true` query
    parameter to remove sample-bound policies and pipelines (returning HTTP `409 Conflict` when
    dependents exist and `?cascade=true` is omitted, or when an active run blocks cascading
    deletion); passing `?cascade=true` additionally requires `policies:author` and
    `pipelines:manage` alongside `connections:manage`.
  - `POST /api/connections/test`, `POST /api/connections/{id}/test`, `POST /api/sinks/test`, and
    `POST /api/sinks/{id}/test` (`connections:manage`) run control-plane-only pre-flight validation
    (`preflight_connection_probe_for_user` and `preflight_sink_probe_for_user`: configuration
    syntax, ADR 0008 inline-credential rejection, secret reference existence and credential purpose
    validation without unwrapping, and SSRF hostname policy checks — never opening data-plane
    sockets or reading local filesystems) behind a bounded concurrency semaphore
    (`DEFAULT_PROBE_MAX_CONCURRENCY = 8`, returning HTTP `429 Too Many Requests` when saturated).
    When pre-flight passes, the server enqueues a `ProbeJob`, emits
    `RealtimeEventKind::ProbeJobUpdated`, and long-polls for up to `DEFAULT_PROBE_LONG_POLL_TIMEOUT`
    (`5 s`) for an active worker to finish before returning a partial response containing `job_id`
    for follow-up via `GET /api/probe-jobs/{job_id}` (`connections:manage`). Workers primarily
    lease probe work via `POST /api/worker/work/lease`, execute live authenticated data-plane
    probes, and report status via `/api/worker/probes/{job_id}/progress`,
    `/api/worker/probes/{job_id}/complete`, and `/api/worker/probes/{job_id}/fail`
    (`worker:execute`); legacy `/api/worker/probes/lease` remains available as a fallback endpoint
    for rolling upgrades.
  - **Probe secret hardening (ADR 0008):** only secrets whose `purpose` is in
    `ALLOWED_CREDENTIAL_SECRET_PURPOSES` (`connection_credential`, `sink_credential`,
    `backup_cert`, `connection_auth`) may be attached as primary `secret_id` credentials on
    connections, sinks, or probe jobs (`tls_client_cert` is valid only for PostgreSQL mTLS client
    authentication via `config.tls_client_secret_id`; `ssh_tunnel_credential` is valid only for SSH
    bastion tunneling via `ssh_tunnel_secret_id`; `smtp_credential` is valid only for workspace SMTP
    relay settings; `webhook_signing` is valid only for notification channels).
    Attaching a secret to a draft probe (`POST /api/connections/test`, `POST /api/sinks/test`)
    requires `keys:manage` unless the secret
    is already bound to a saved connection or sink with the same kind and canonical target endpoint
    (`extract_secret_target_binding`), and connection/sink updates that alter target-directing
    fields (`target_endpoint_changed`) enforce the same `keys:manage` / target-binding rule.
    `preflight_connection_probe_for_user` and `preflight_sink_probe_for_user` redact secret `name`
    and `version` from step messages by default unless the caller holds `Permission::KeysRead`.
  - **Control-plane SSRF policy (`probes::ProbePolicy`, `--probe-allow-private-networks`, & dev-only `--probe-allow-loopback`):**
    unconditionally blocks cloud metadata (`169.254.169.254`/`fd00:ec2::254`), link-local,
    unspecified, multicast, broadcast, reserved, and IPv4-mapped/compatible IPv6 equivalents; blocks
    loopback (`127.0.0.0/8`, `::1`, `localhost`) by default unless dev-only `--probe-allow-loopback`
    is set; and blocks RFC 1918, CGNAT (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`) by default
    unless `--probe-allow-private-networks` is set. On `unbak-server`, these flags govern
    control-plane pre-flight hostname checks and outbound notification webhooks; live data-plane
    probe egress is enforced independently on `unbak-worker`.
    Pre-flight rejections classify the blocked target via `probes::SsrfBlockKind` to emit targeted
    deployment-neutral operator remediation hints:
    - `PrivateNetwork`: advises starting `unbak-server` with `--probe-allow-private-networks` and
      enabling private-network probes on `unbak-worker` (or setting
      `probes.allowPrivateNetworks=true` in Helm) to probe private RFC 1918, CGNAT, or IPv6 ULA
      addresses.
    - `Loopback`: explains that probing loopback addresses (`localhost`, `127.0.0.0/8`, `::1`) is
      blocked by security policy and advises starting `unbak-server` with `--probe-allow-loopback`
      (and enabling loopback probes on `unbak-worker`) for native local development (dev-only),
      using container service hostnames (`postgres`, `clickhouse`, `minio`) in Docker Compose, or
      targeting a ClusterIP Service / VPC address in Helm.
    - `AlwaysBlocked`: explains that probing link-local, cloud metadata, and reserved addresses is
      unconditionally blocked by control-plane security policy.
- **Outbound notification channels, SMTP relay & delivery retry (`notifications:manage`):**
  - `GET` / `PUT` / `DELETE /api/notifications/smtp` (`notifications:manage` and
    `user.require_platform_admin()`) inspect, configure,
    and clear workspace SMTP relay settings (`WorkspaceSmtpSettings`), storing SMTP passwords
    envelope-encrypted at rest under purpose `smtp_credential`. Workspace SMTP powers both outbound
    `NotificationChannelKind::Email` (`email`) alert channels (alongside `generic_webhook` and
    `slack_webhook` channels) and synchronous transactional user invitation and password reset
    emails sent via `send_transactional_email` (`TransactionalEmailOutcome`, applying the same
    `ProbePolicy` SSRF and TLS validation). `POST /api/notifications/smtp/test`
    (`notifications:manage` and `user.require_platform_admin()`) validates draft SMTP settings,
    `keys:manage` secret-binding rules, and
    `ProbePolicy` SSRF checks before running a TLS/STARTTLS/AUTH `NOOP` connection check (or
    sending a metadata-only synthetic test email when `test_recipient` is supplied).
  - `GET` / `POST /api/notifications/channels`, `GET` / `PATCH` / `DELETE /api/notifications/channels/{id}`,
    `POST /api/notifications/channels/test` (draft channel pre-save test with `keys:manage`
    secret-binding validation), `POST /api/notifications/channels/{id}/test`,
    `GET /api/notifications/deliveries`, and `POST /api/notifications/deliveries/{id}/retry` manage
    scoped alert channels across `NotificationChannelKind` (`generic_webhook`, `slack_webhook`, and
    `email` for metadata-only email alerts delivered via the workspace SMTP relay), test delivery,
    inspect delivery history, and replay failed deliveries. `NotificationChannel` also records
    optional metadata-only `auto_paused_reason` (for example `"scoped_pipeline_deleted"` when its
    last scoped pipeline is deleted).
  - **Split schema drift emission & legacy routing:** discovery completion emits
    `schema_drift_breaking` (`Warning` severity) when breaking changes are detected, or
    `schema_drift_non_breaking` (`Info` severity) otherwise.
    `NotificationRoutingSnapshot::from_channels` expands legacy `schema_drift_detected` channel
    subscriptions to both `schema_drift_breaking` and `schema_drift_non_breaking` while deduplicating
    channels, and `console_path_for_event` routes all three schema drift kinds to
    `/catalog?view=changes`.
  - Asynchronous alert fan-out dispatches deliveries through bounded per-channel queues
    (`DEFAULT_NOTIFICATION_CHANNEL_QUEUE_CAPACITY` = `1024`), limiting concurrent in-flight
    deliveries per channel to `DEFAULT_NOTIFICATION_MAX_CONCURRENCY_PER_CHANNEL` (`2`) and exiting
    idle per-channel workers after `DEFAULT_NOTIFICATION_CHANNEL_IDLE_TIMEOUT` (`60 s`).
  - Outbound test and retry requests (`POST /api/notifications/smtp/test`,
    `POST /api/notifications/channels/test`, `POST /api/notifications/channels/{id}/test`, and
    `POST /api/notifications/deliveries/{id}/retry`) are bounded by `probe_semaphore` (returning
    HTTP `429 Too Many Requests` when saturated), SSRF-checked against `ProbePolicy`, and recorded
    in the signed audit log (including `notification.delivery.retry`).
  - **Webhook signing secret hardening, custom headers & payload properties (ADR 0008 / ADR 0012):**
    attaching `secret_id` is permitted only on `generic_webhook` notification channels and only for
    secrets whose `purpose` is in `ALLOWED_WEBHOOK_SECRET_PURPOSES` (`webhook_signing`).
    `generic_webhook` channels (`NotificationChannel`) and draft tests
    (`TestNotificationChannelDraftRequest` via `POST /api/notifications/channels/test`) also accept
    `custom_headers` (`0..=16` entries, each specifying either a plain-text `value` or a
    `webhook_signing` `secret_id` with an optional `value_prefix`) and `payload_properties`
    (`0..=32` top-level JSON entries supporting `{variable}` templates); both fields are rejected on
    `slack_webhook` and `email` channels. Attaching or changing a signing secret or secret-backed
    custom header, or changing the destination URL of a signed or secret-header-backed notification
    channel, additionally requires `keys:manage` (enforced via
    `validate_notification_channel_secret_binding`, returning HTTP `403 Forbidden` otherwise).
- **Health, runtime system status, worker fleet tracking & startup storage warnings:**
  - `GET /healthz` is unauthenticated and returns `HealthResponse` (`{ status, version, storage_mode }`, with `storage_mode: "in_memory"`), intentionally omitting environment configuration flags.
  - `GET /api/system/status` requires `AuthUser` (returning HTTP `401 Unauthorized` when unauthenticated and allowing any authenticated role, including `viewer`) and returns `SystemStatusResponse` (`{ storage_mode, ephemeral, ignored_database_url, active_workers_count, stale_workers_count, fleet_status, last_worker_seen_at }`).
  - `GET /api/system/workers` requires `AuthUser` (returning HTTP `401 Unauthorized` when unauthenticated and allowing any authenticated role, including `viewer`) and returns `Vec<WorkerStatus>` listing passively tracked `unbak-worker` instances with health status, activity, uptime, last-seen timestamps, and optional memory limit telemetry (`default_memory_limit_bytes`, `effective_memory_ceiling_bytes`).
  - `GET /api/system/settings`, `PUT /api/system/settings/{key}`, and `DELETE /api/system/settings/{key}` require `system:settings_manage` and `user.require_platform_admin()` to inspect, override, and reset live runtime environment settings without restarting `unbak-server`.
  - **Dedicated Prometheus `/metrics` listener (`--metrics-bind`, `UNBAK_METRICS_BIND`):** when configured via `--metrics-bind` (falling back to `UNBAK_METRICS_BIND` when omitted), `unbak-server` binds a separate OpenMetrics text exposition router (`ServerMetrics` / `build_metrics_router` in `crates/unbak-server/src/metrics.rs`) serving `GET /metrics` with normalized HTTP request counters, latency histograms, and worker fleet gauges; when unset, no metrics port is opened.
  - `GET /api/governance/readiness` (`catalog:read`) returns lightweight O(1) `GovernanceReadiness` flags (`{ has_connections, has_snapshots, has_approver }`, where `has_approver` is `true` when at least one active user holds `policies:approve`) for the governance workflow bar without loading full connection or snapshot lists.
  - On startup, `log_in_memory_storage_warnings` (`crates/unbak-server/src/main.rs`) emits a `WARN` log noting that `unbak-server` runs with ephemeral `InMemoryStore` (state resets on restart) and emits a second `WARN` log listing `ignored_env_vars` whenever `DATABASE_URL` or `UNBAK_DB_MAX_CONNECTIONS` is set to a non-empty value.
- **OpenAPI 3.1:** served at `GET /api/openapi.json` and exported to `docs/api/openapi.json` so
  `ui/` generates TypeScript types directly from the server contract.
- **Cargo features (`crates/unbak-server/Cargo.toml`):** `default = []`; optional `test-support`
  gates integration-test helpers on `AppState`, `InMemoryStore`, `EventHub`, `probes`, and
  `notifications` so production binaries omit test-only configuration overrides and hooks.
