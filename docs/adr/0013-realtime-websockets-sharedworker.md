# ADR 0013 · Real-Time WebSockets inside a SharedWorker for Live Governance Sync & Notifications

- Status: accepted (2026-12-08)
- Extends: [ADR 0003 (Control plane Axum + Postgres)](0003-control-plane-axum-postgres.md), [ADR 0005 (React UI)](0005-react-ui.md), [ADR 0006 (Deny by default)](0006-deny-by-default.md), [ADR 0012 (Granular RBAC & PQC)](0012-rbac-permissions-and-pqc.md)

## Context

`unbak` is a multi-role governance platform where **Data Stewards**, **Approvers**, **Operators**, **Administrators**, and **Viewers** collaborate concurrently across all seven screens of the console (`Connections & Snapshots`, `Catalog Explorer`, `Classification Queue`, `Policy Editor`, `Approvals`, `Pipelines & Runs`, and `Users & Access`).

Without real-time server push:

1. Approvers waiting on four-eyes reviews, operators monitoring shared pipeline runs, and administrators reviewing user/role/PQC updates see stale data until manually refreshing.
2. When an administrator grants a user new permissions, revokes a session, deactivates an account, or rotates NIST PQC keys (`ML-KEM-768` / `ML-DSA-65`), open tabs only discover the change on their next HTTP request.
3. Opening one WebSocket per browser tab wastes server file descriptors and multiplies heartbeat traffic when governance analysts keep several tabs open simultaneously.
4. Putting bearer tokens in WebSocket URL query strings (`?token=...`) risks leaking `ML-DSA-65` bearer tokens into reverse-proxy logs, browser history, and referer headers.

## Decision

### 1. Authenticated Server Event Hub & WebSocket Endpoint (`GET /api/events/ws`)

`crates/unbak-server/src/events.rs` adds a zero-`unsafe` WebSocket event stream backed by `axum::extract::ws` and `tokio::sync::broadcast`:

- **In-band first-frame authentication (zero tokens in URLs):** Clients upgrade `GET /api/events/ws` with no credentials in the URL or subprotocol header, then immediately send `{"type":"auth","token":"unbak_pqt_..."}` within `WS_AUTH_TIMEOUT` (5 seconds). Incoming WebSocket frames and messages are capped at `16 KiB` (`WS_MAX_MESSAGE_SIZE` / `WS_MAX_FRAME_SIZE`) before deserialization, concurrent live sockets are bounded per server instance (`DEFAULT_MAX_WS_CONNECTIONS = 1024`, returning HTTP `429 Too Many Requests` when saturated), and `WsClientFrame::Auth` stores the bearer token inside a non-`Clone` `ZeroizingSecret` buffer (ADR 0008). The server validates the token using the exact same `authenticate_bearer_token` path used by REST handlers (verifying both the FIPS 204 `ML-DSA-65` signature and active revocation state in `api_tokens`). Missing, invalid, or timed-out authentication closes the socket with application close code `4401` (`WS_CLOSE_UNAUTHORIZED`).
- **Metadata-only event taxonomy (zero PHI/secrets on the wire):** `EventHub` fans out 38 strongly typed `RealtimeEventKind` variants spanning every mutating control-plane handler across the console (connections, sinks, snapshots, discovery jobs, schema drift, catalog docs, classification reviews & custom rule packs, audited unmask notifications, policy authoring/submissions/decisions, pipelines & schedules, run lifecycle & partition updates, users, roles, keys, and PQC key rotations). Events carry resource IDs, actor identity, target screen, severity, and a human-readable summary — **never** sample values, passwords, DEKs, or raw row payloads.
- **Deny-by-default server-side RBAC filtering:** Every subscriber evaluates `can_receive_event(&effective_permissions, &event)` before sending any frame:
  - `pqc_keys_rotated`: all authenticated users (so every client refreshes its `ML-KEM-768` / `ML-DSA-65` public key cache).
  - `sample_unmasked`: only holders of `audit:read` or `samples:unmask`.
  - `key_created` / `key_rotated`: only holders of `keys:read`, `keys:manage`, or `audit:read`.
  - `user_*` / `role_*`: only holders of `users:manage`, `roles:manage`, or `audit:read`.
  - Governance & catalog events: holders of `catalog:read`.
- **Live profile expansion, expiry enforcement & instant session revocation:** Subscribers re-validate their bearer token and effective permissions against `MetadataStore` whenever (a) an auth-affecting event targets the subscriber (`affected_user_ids` matches or is a role-wide broadcast), (b) the subscriber lags (`RecvError::Lagged`, before emitting `Resync`), (c) a client sends `Ping` (before emitting `Pong`), or (d) the periodic `DEFAULT_WS_AUTH_RECHECK_INTERVAL` (`60 s`) timer ticks:
  - If the session expired or was revoked, deactivated, or downgraded (ADR 0012), the server immediately pushes `{"type":"session_revoked","reason":"..."}` and closes the socket with code `4401`.
  - Transient store errors close the socket with standard `1011` (`WS_CLOSE_INTERNAL_ERROR`) so the client reconnects cleanly without falsely logging out.
  - If the user's roles or permissions expanded without revocation, the server pushes `{"type":"profile_updated","user":{...}}` so the browser updates capabilities live without forcing sign-out.
- **Lag recovery, heartbeats & graceful shutdown:** After passing re-validation, slow consumers receiving `RecvError::Lagged(skipped)` receive a `{"type":"resync","skipped":N}` frame instructing the client to invalidate React Query caches. JSON `ping`/`pong` frames keep connections healthy across proxies and load balancers. Every active WebSocket task observes `EventHub`'s `CancellationToken` (wired into `unbak-server`'s shutdown signal), sending `1001 Going Away` (`WS_CLOSE_GOING_AWAY`) and rejecting new upgrades with HTTP `503` while draining so `axum::serve(...).with_graceful_shutdown(...)` never hangs on open sockets.

### 2. Browser `SharedWorker` Multiplexer, Direct-WS Fallback & Mock Parity (`ui/src/lib/realtime/`)

- **User-keyed `SharedWorker` multiplexing with per-tab token failover (`sharedWorker.ts` + `workerCore.ts`):** On desktop browsers supporting `SharedWorker` (Chrome, Firefox, Edge, macOS Safari), `RealtimeClient` connects to a Vite module `SharedWorker` (`new SharedWorker(new URL('./sharedWorker.ts', import.meta.url), { type: 'module', name: 'unbak-realtime-ws' })`). The worker keys channels by `user:${userId}` and tracks each attached tab port's bearer token so:
  - Multiple open tabs for the **same signed-in user** share **one** WebSocket connection even when each tab logged in independently with a distinct random-nonce `ML-DSA-65` bearer token. When the active-token tab closes or logs out, the hub seamlessly hands off auth to a remaining tab's token (`{"type":"auth","token":"..."}` or failover reconnect).
  - Tabs signed in as **different users** maintain strictly isolated WebSockets so server-side RBAC filtering never leaks across users.
  - Tabs emit `port_closing` on both `beforeunload` and `pagehide` (with bfcache `pageshow` recovery), and the worker probes attached ports with `port_ping`/`port_pong` on each heartbeat tick so crashed/discarded tabs are automatically pruned and orphaned upstream sockets close cleanly.
  - Reconnect uses exponential backoff (`1 s` → `15 s`), stops immediately on terminal `4401` / `session_revoked` once no valid sibling tab token remains, and closes the socket cleanly when the last tab port disconnects.
- **Transparent Direct-WebSocket fallback:** On browsers without `SharedWorker` (e.g., iOS/iPadOS Safari WebKit) or restricted contexts where `SharedWorker` construction throws, `RealtimeClient` seamlessly runs the identical `SharedWorkerHub` state machine over a per-tab direct WebSocket.
- **Standalone MSW + `BroadcastChannel` parity (`mockRealtimeBus.ts`):** When running standalone mock mode (`VITE_USE_MOCKS=true`), Vitest, or multi-tab Playwright E2E tests, mutating MSW handlers broadcast events and serialized state deltas over `BroadcastChannel('unbak-mock-realtime-v1')` using an exact TypeScript mirror of `can_receive_event`, exercising live UI updates, live profile expansion, and instant cross-tab session revocation without a running backend.

### 3. Live Cache Invalidation & Accessible Notifications UI (`ui/`)

- `RealtimeProvider` (`ui/src/context/RealtimeContext.tsx`) always runs `resolveRealtimeInvalidations` on incoming events across all 38 event kinds (keeping same-user multi-tab sessions, CLI mutations, and `['audit']` queries live while suppressing duplicate self-toasts) — including live `['runs']` invalidation so concurrent runs started by another operator or the UTC cron scheduler automatically appear and stream progress on `Pipelines & Runs`.
- `RealtimeHeaderControls` and `RealtimeToastStack` (`ui/src/components/RealtimeNotifications.tsx`) render a compact live sync status pill (`SharedWorker WS` / `Direct WS` / `Live Sync`), a Notifications Bell with unread badge and responsive Activity Feed popover with one-click screen jumps and focus restoration on close (`Escape` / Close button), and a persistently mounted `aria-live="polite"` toast container that avoids `role="status"` collisions with form banners and preserves Material 3 light/dark contrast and 0 px horizontal overflow across `375×667` iPhone SE through `3840×2160` Apple TV 4K.

## Consequences

- **Positive:** Every governance screen updates automatically across concurrent sessions with minimal server socket overhead, immediate remote revocation enforcement, live permission expansion, zero tokens in URLs, and full iOS Safari compatibility.
- **Trade-offs:** `EventHub` uses an in-process `tokio::sync::broadcast` channel matching the current single-replica `InMemoryStore`.
- **Future multi-replica path:** When horizontal `unbak-server` replicas are deployed behind a load balancer with Postgres persistence, `EventHub` can bridge through Postgres `LISTEN`/`NOTIFY` (or an external pub/sub broker) with zero changes to the `/api/events/ws` wire schema or browser `SharedWorker` client.

## Implementation Updates (2026-12-13)

Subsequent WebSocket hardening in `crates/unbak-server/src/events.rs` extends the accepted design above:

- **`Origin` header validation (`403 Forbidden`):** During the `GET /api/events/ws` upgrade handshake, `ws_events_handler` validates the `Origin` header via `is_allowed_ws_origin` against the configured `allowed_origins` list or the request `Host` header. Duplicate, malformed, non-HTTP(S), `null`, or disallowed origins are rejected with HTTP `403 Forbidden`, while non-browser clients omitting `Origin` remain permitted.
- **Isolated pre-auth handshake slots, per-user socket cap, and RFC 6455 close code `1013`:**
  - Unauthenticated upgrades awaiting the first-frame `auth` payload are bounded separately to `64` concurrent slots (`DEFAULT_MAX_WS_PRE_AUTH_CONNECTIONS = 64`), returning HTTP `429 Too Many Requests` when saturated so unauthenticated handshakes cannot starve live authenticated sockets.
  - Once authenticated, the pre-auth permit is released and the connection promotes into both the global authenticated cap (`DEFAULT_MAX_WS_CONNECTIONS = 1024`) and a `16` per-user authenticated socket cap (`DEFAULT_MAX_WS_CONNECTIONS_PER_USER = 16`). Exceeding either cap sends a `too_many_requests` error frame and closes the socket with RFC 6455 close code `1013` (`WS_CLOSE_TRY_AGAIN_LATER`).
- **O(1) SHA-256 `token_hash` steady-state re-validation on `Ping` and recheck ticks:** Full `ML-DSA-65` signature verification runs only on initial first-frame authentication and in-band `WsClientFrame::Auth` token rotations. On steady-state `WsClientFrame::Ping` frames (as well as periodic `DEFAULT_WS_AUTH_RECHECK_INTERVAL` (`60 s`) ticks, targeted auth mutations, and `RecvError::Lagged` recovery), the server calls `revalidate_ws_session` for O(1) SHA-256 `token_hash` revocation, expiry, and live permission checks via `authenticate_token_hash`, and resets `recheck_interval` after each successful check.
- **Console expansion to 10 authenticated screens, 38 event kinds, and direct `GET /api/runs` invalidation (2026-12-14):** The Governance Console expanded from 7 to 10 authenticated screens (plus `LoginScreen`), adding dedicated `Keys & Secrets`, `Security & Audit`, and `Account` (`Account Settings`) screens alongside the 2-tab `Users & Access` screen (see [ui/README.md](../../ui/README.md)). `RealtimeEventKind` expanded from 31 to 38 variants (adding `discovery_job_updated`, `schema_drift_detected`, `pipeline_updated`, `pipeline_deleted`, and `classification_rule_pack_{created,updated,deleted}`), and self-service logout, password change, and individual personal-token revocation immediately trigger targeted `session_revoked` / `4401` disconnects. In `ui/src/context/RealtimeContext.tsx`, `RealtimeProvider` routes cache invalidations through `resolveRealtimeInvalidations` and `Pipelines & Runs` queries `GET /api/runs` directly via `useRuns` instead of the removed client-side `SESSION_RUNS_KEY` session store.
