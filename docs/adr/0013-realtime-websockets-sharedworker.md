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

- **In-band first-frame authentication (zero tokens in URLs):** Clients upgrade `GET /api/events/ws` with no credentials in the URL or subprotocol header, then immediately send `{"type":"auth","token":"unbak_pqt_..."}` within `WS_AUTH_TIMEOUT` (5 seconds). The server validates the token using the exact same `authenticate_bearer_token` path used by REST handlers (verifying both the FIPS 204 `ML-DSA-65` signature and active revocation state in `api_tokens`). Missing, invalid, or timed-out authentication closes the socket with application close code `4401` (`WS_CLOSE_UNAUTHORIZED`).
- **Metadata-only event taxonomy (zero PHI/secrets on the wire):** `EventHub` fans out 27 strongly typed `RealtimeEventKind` variants spanning every mutating control-plane handler across all 7 screens (connections, sinks, snapshots, catalog docs, classification reviews, audited unmask notifications, policy authoring/submissions/decisions, pipelines, run lifecycle & partition updates, users, roles, keys, and PQC key rotations). Events carry resource IDs, actor identity, target screen, severity, and a human-readable summary — **never** sample values, passwords, DEKs, or raw row payloads.
- **Deny-by-default server-side RBAC filtering:** Every subscriber evaluates `can_receive_event(&effective_permissions, &event)` before sending any frame:
  - `pqc_keys_rotated`: all authenticated users (so every client refreshes its `ML-KEM-768` / `ML-DSA-65` public key cache).
  - `sample_unmasked`: only holders of `audit:read` or `samples:unmask`.
  - `key_created` / `key_rotated`: only holders of `keys:read`, `keys:manage`, or `audit:read`.
  - `user_*` / `role_*`: only holders of `users:manage`, `roles:manage`, or `audit:read`.
  - Governance & catalog events: holders of `catalog:read`.
- **Live profile expansion & instant session revocation:** Whenever a `user_*` or `role_*` mutation occurs, each live WebSocket task re-validates its token and effective permissions against `UserStore`:
  - If the session was revoked, deactivated, or downgraded (ADR 0012), the server immediately pushes `{"type":"session_revoked","reason":"..."}` and closes the socket with code `4401`.
  - If the user's roles or permissions expanded without revocation, the server pushes `{"type":"profile_updated","user":{...}}` so the browser updates capabilities live without forcing sign-out.
- **Lag recovery & heartbeats:** Slow consumers receiving `RecvError::Lagged(skipped)` receive a `{"type":"resync","skipped":N}` frame instructing the client to invalidate React Query caches. JSON `ping`/`pong` frames keep connections healthy across proxies and load balancers.

### 2. Browser `SharedWorker` Multiplexer, Direct-WS Fallback & Mock Parity (`ui/src/lib/realtime/`)

- **Session-keyed `SharedWorker` multiplexing (`sharedWorker.ts` + `workerCore.ts`):** On desktop browsers supporting `SharedWorker` (Chrome, Firefox, Edge, macOS Safari), `RealtimeClient` connects to a Vite module `SharedWorker` (`new SharedWorker(new URL('./sharedWorker.ts', import.meta.url), { type: 'module', name: 'unbak-realtime-ws' })`). The worker keys channels by `(userId, hash(token))` so:
  - Multiple open tabs for the **same signed-in user** share **one** WebSocket connection.
  - Tabs signed in as **different users** maintain strictly isolated WebSockets so server-side RBAC filtering never leaks across users.
  - Reconnect uses exponential backoff (`1 s` → `15 s`), stops immediately on terminal `4401` / `session_revoked`, and closes the socket cleanly when the last tab port disconnects.
- **Transparent Direct-WebSocket fallback:** On browsers without `SharedWorker` (e.g., iOS/iPadOS Safari WebKit) or restricted contexts where `SharedWorker` construction throws, `RealtimeClient` seamlessly runs the identical `SharedWorkerHub` state machine over a per-tab direct WebSocket.
- **Standalone MSW + `BroadcastChannel` parity (`mockRealtimeBus.ts`):** When running standalone mock mode (`VITE_USE_MOCKS=true`), Vitest, or multi-tab Playwright E2E tests, mutating MSW handlers broadcast events and serialized state deltas over `BroadcastChannel('unbak-mock-realtime-v1')` using an exact TypeScript mirror of `can_receive_event`, exercising live UI updates, live profile expansion, and instant cross-tab session revocation without a running backend.

### 3. Live Cache Invalidation & Accessible Notifications UI (`ui/`)

- `RealtimeProvider` (`ui/src/context/RealtimeContext.tsx`) maps all 27 event kinds via `applyRealtimeEventToCache` to the exact TanStack React Query keys across all 7 screens — including `SESSION_RUNS_KEY` auto-discovery so concurrent runs started by another operator automatically appear and stream progress on `Pipelines & Runs`.
- `RealtimeHeaderControls` and `RealtimeToastStack` (`ui/src/components/RealtimeNotifications.tsx`) render a compact live sync status pill (`SharedWorker WS` / `Direct WS` / `Live Sync`), a Notifications Bell with unread badge and responsive Activity Feed popover with one-click screen jumps, and an auto-dismissing `aria-live="polite"` toast stack that avoids `role="status"` collisions with form banners and preserves Material 3 light/dark contrast and 0 px horizontal overflow across `375×667` iPhone SE through `3840×2160` Apple TV 4K.

## Consequences

- **Positive:** Every governance screen updates automatically across concurrent sessions with minimal server socket overhead, immediate remote revocation enforcement, live permission expansion, zero tokens in URLs, and full iOS Safari compatibility.
- **Trade-offs:** `EventHub` uses an in-process `tokio::sync::broadcast` channel matching the current single-replica `InMemoryStore`.
- **Future multi-replica path:** When horizontal `unbak-server` replicas are deployed behind a load balancer with Postgres persistence, `EventHub` can bridge through Postgres `LISTEN`/`NOTIFY` (or an external pub/sub broker) with zero changes to the `/api/events/ws` wire schema or browser `SharedWorker` client.
