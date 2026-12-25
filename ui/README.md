# unbak Governance UI (`ui/`)

React + TypeScript + Vite single-page console for `unbak` governance, de-identification, four-eyes approvals, pipeline runs, granular RBAC administration, end-to-end NIST post-quantum cryptography, and real-time `SharedWorker` WebSocket synchronization (ADR 0005, [ADR 0012](../docs/adr/0012-rbac-permissions-and-pqc.md), [ADR 0013](../docs/adr/0013-realtime-websockets-sharedworker.md)).

## Screens

Before sign-in, `App.tsx` renders **`LoginScreen`** (`src/screens/LoginScreen.tsx`). Once authenticated, `AppShell` (`src/components/AppShell.tsx`) queries `GET /api/system/status` via `useSystemStatus` (`src/api/hooks.ts`) to surface ephemeral-storage notices—a dismissible top banner (`ephemeral-storage-banner`) and a navigation-rail indicator (`rail-storage-mode-indicator`)—and provides **10 authenticated screens**:

1. **Connections & Snapshots**: register, test, inline-edit, and delete source connections (`mssql-bak`, `postgres`) and ClickHouse/Iceberg sinks — including optional SSH bastion tunnel fields (`ssh_tunnel_method`, `ssh_tunnel_host`, `ssh_tunnel_port`, `ssh_tunnel_user`, `ssh_tunnel_host_key_fingerprint`, and `ssh_tunnel_secret_id` in `src/components/ConnectorFormFields.tsx`) for `postgres` sources and `clickhouse` sinks, plus PostgreSQL TLS/mTLS controls (`PostgresTlsPanel` in `src/components/ConnectorFormFields.tsx`) where `validateAndBuildConnectionPayload` requires PEM CA certificates for `verify-ca`/`verify-full`, rejects private keys in CA input, enforces `tls_client_cert` purpose checks on `tls_client_secret_id`, and displays an `sslmode=disable` warning banner when configured TLS credentials would be omitted — and list the snapshots discovered for each source; inline connection and sink edit saves are decoupled from test probe results and succeed independently of probe outcomes (including saving without live verification). Operators with `connections:manage` can also load or remove the built-in synthetic healthcare sample dataset (`POST` / `DELETE /api/onboarding/sample-dataset` in `src/screens/ConnectionsSnapshotsScreen.tsx`); sample removal queries archived dependent policies (`includeArchived: true`), detects HTTP 409 cascade conflicts, and surfaces `Archived Policy` badges alongside a `Retry with Cascade Removal` recovery action in `src/components/RemoveSampleDatasetDialog.tsx`. The five-step Getting Started checklist (`src/lib/onboarding.ts`) includes step `4. Add an Approver` (driven by `has_approver`), and when `isEphemeralStorage` is true it also renders an ephemeral-storage notice (`getting-started-ephemeral-note`) noting whether `DATABASE_URL` is configured and ignored.
2. **Catalog Explorer**: connection → snapshot picker, schema/table tree and a virtualized column grid (`@tanstack/react-table` + `@tanstack/react-virtual`) for tables with 1,000+ columns.
3. **Classification Queue**: detector evidence and score, accept / reject / override (one at a time or for a selection), server-masked samples, `samples:unmask`-gated audited unmask, and custom classification rule packs (`classifications:rules_manage`).
4. **Policy Editor**: deny-by-default table/column allow-list built from the source's latest catalog, **All Columns** cross-table view, **Privacy Hub** protection coverage summary strip (`src/components/PrivacyHubSummaryStrip.tsx`, which gates CSV and JSON export while `isSyncing` is active and binds exported metadata via `ResolvedPrivacySummary` in `src/lib/privacySummary.ts` and `src/screens/PolicyEditorScreen.tsx` to `versionLabel`, `isDraft`, `snapshotId`, and `requestHash`), per-column action and classification (including path-targeted `json_mask`/`xml_mask` rules, `fake` `link_group` correlation, and shared leaf transform parameter editing via `LeafTransformParamsEditor` and `KeyReferenceField` in `src/components/LeafTransformParamsEditor.tsx`), reusable transform presets (`src/components/TransformPresetDrawer.tsx`), FK subsetting with table modes, policy-scoped `virtual_foreign_keys`, and live subset row/byte estimation (`POST /api/policies/{id}/subset-estimate` via `usePolicySubsetEstimate` in `src/components/SubsettingPanel.tsx`), entity binding, row rules, JSON import/export, stateless transform previews, version history drawer with approved-baseline diff and restore, inline metadata edit, policy cloning, and soft-archive/restore. Saving creates a new draft version (versions are immutable); the server validates it. When `has_approver` is `false`, `NoApproverCallout` (`src/components/NoApproverCallout.tsx`) warns authors on the Policy Editor and inside `PreSubmitDiffDialog`.
5. **Approvals (Four-Eyes)**: server-aggregated queue (`GET /api/approvals/queue`) of in-review versions with a diff against the latest approved (or prior) version, schema drift resolution, peer approve / reject, and `NoApproverCallout` (`src/components/NoApproverCallout.tsx`) when `has_approver` is `false`.
6. **Pipelines & Runs**: create, edit, clone, filter, schedule (cron with optional IANA timezone, default UTC, plus schedule failure warning and auto-pause thresholds), configure per-partition exponential backoff via the **Retry Policy** editor, configure ordered post-commit SQL scripts via `PostJobScriptsEditor` (`src/components/PostJobScriptsEditor.tsx`), bulk-pause/resume schedules, and delete pipelines, dry-run plan, start runs, browse paginated date-range Run History filters (including the `post_job` run status) and server-side run ID search (`q`), follow a run's partitions to commit with `retrying` countdowns from `next_attempt_at` and per-table rollups with **Duration** and **Throughput** columns (`src/lib/runMetrics.ts`), inspect per-script outcomes in the **Post-Job Scripts** run detail tab, inspect and filter the **Execution Logs** tab with log download, retry failed partitions in place (`POST /api/runs/{id}/retry-failed`), abort, compliance report and column lineage (with automatic live discovery of runs started concurrently by other operators).
7. **Keys & Secrets** (`src/screens/KeysSecretsScreen.tsx`, `keys:read` / `keys:manage`): inspect envelope-encrypted tokenization, date-shift, fake-seed, connector-credential, and `webhook_signing` DEKs, filter by purpose or unused-only state (synced to deep-link query params `secretId`, `purpose`, and `unused`), jump to referencing resources via clickable `UsageChip` links (Connections, Policy Editor, and Security & Alerts), provision secrets sealed client-side with `ML-KEM-768` via `CreateSecretDialog` (which queries `GET /api/keys/metadata` through `useKeyMetadata` to prefill `active_kek_id`, sends `kek_id` optionally so the server defaults to its active KEK when left blank, preserves user inputs on submission errors, and clears secret plaintext on close or successful creation), edit secret metadata or replace user-supplied secret material in place via `EditSecretDialog` (`PATCH /api/keys/{id}`), delete unreferenced secrets (`DELETE /api/keys/{id}`), and rotate keys. Connector forms discover allowed credential secrets through `GET /api/connections/credential-keys` (`connections:manage` or `keys:read`).
8. **Users & Access** (`src/screens/UserManagementScreen.tsx`): two-tab identity & RBAC administration console:
   - **Users** (`users:manage`): search/filter users, provision accounts with **ML-KEM-768** encrypted credentials, assign built-in or custom roles, configure per-user `grant` / `deny` permission overrides with live effective-permissions preview, inspect/revoke user personal API tokens, reset passwords via ML-KEM-768, revoke sessions, deactivate/reactivate, and delete accounts (with self-lockout, last-admin, and high-risk confirmation guardrails).
   - **Roles & Permissions** (`roles:manage`): create, customize, and delete custom roles across the grouped 18-permission matrix with high-risk and session-revocation warnings.
9. **Security & Audit** (`src/screens/SecurityAuditScreen.tsx`, `audit:read` / `keys:manage` / `notifications:manage`, plus the **System Status** tab): inspect active & retired FIPS 203 `ML-KEM-768` and FIPS 204 `ML-DSA-65` keys, rotate PQC keys (`keys:manage`), filter (including actor/resource filters) and sort (`asc` oldest first or `desc` newest first) the audit log with an expandable event detail drawer and export (`audit:read`), configure outbound **Alert Channels & Webhooks** — including `generic_webhook`, `slack_webhook`, and `email` alert channels alongside workspace SMTP relay settings (`GET`/`PUT`/`DELETE /api/notifications/smtp` in `src/components/NotificationChannelsPanel.tsx`) — with scoped routing, inspect deliveries, and trigger manual delivery retry (`notifications:manage`), monitor control-plane storage status and passively tracked `unbak-worker` fleet health in the **System Status** tab (`src/components/SystemStatusPanel.tsx`, `src/components/WorkerFleetStatus.tsx`, backed by `GET /api/system/status` and `GET /api/system/workers`), including an offline worker command builder that validates path inputs and uses `buildWorkerRemediationCommand` (`src/lib/workerCommand.ts`) to inject `--kek-file` and `--allowed-backup-dir` arguments, and run **independent client-side ML-DSA-65 verification** directly in the browser (`@noble/post-quantum`, offloaded by `src/lib/pqcVerifyClient.ts` to the `src/lib/pqcVerify.worker.ts` Web Worker with a chunked fallback when Web Workers are unavailable) alongside server-side chain verification (`GET /api/audit/verify`).
10. **Account** (`src/screens/AccountScreen.tsx`, labeled **Account Settings**): inspect personal profile and effective permissions, and mint, reveal once, inspect (**Scopes** and **Last used** columns), or revoke up to 25 active personal `ML-DSA-65` API tokens (`GET/POST /api/auth/tokens`, `DELETE /api/auth/tokens/{id}`, preset lifetimes `7–365` days) with a **Permission scopes** picker and scope presets (**Worker**, **Read-only**, **All my permissions**) for workers and automation; the header account menu also provides self-service `ML-KEM-768` password change (`POST /api/auth/change-password`) and server-side logout (`POST /api/auth/logout`).

## Real-Time Updates (`SharedWorker` WebSocket & Live Notifications)

All 10 authenticated screens stay automatically synchronized across concurrent users and open browser tabs ([ADR 0013](../docs/adr/0013-realtime-websockets-sharedworker.md)):

- **Session-keyed `SharedWorker` multiplexer (`src/lib/realtime/sharedWorker.ts`, `workerCore.ts`):** Against a live `unbak-server`, the console upgrades `GET /api/events/ws` inside a Vite module `SharedWorker` and authenticates via an in-band first-frame `ML-DSA-65` bearer token (**zero tokens in URL query strings**). Multiple tabs signed in as the same user share **1** WebSocket; tabs signed in as different users keep isolated RBAC-scoped sockets.
- **Direct WebSocket fallback (`src/lib/realtime/client.ts`):** On browsers without `SharedWorker` (such as iPhone/iPad Safari WebKit) or restricted private contexts, the client automatically runs the identical multiplexer state machine over a per-tab WebSocket.
- **Standalone MSW + `BroadcastChannel` parity (`src/lib/realtime/mockRealtimeBus.ts`):** In mock mode (`npm run dev`), Vitest, and multi-tab Playwright tests, mutations broadcast events and state snapshots over `BroadcastChannel('unbak-mock-realtime-v1')` with an exact mirror of server-side RBAC filtering.
- **Automatic UI sync & notifications (`src/context/RealtimeContext.tsx`, `src/components/RealtimeNotifications.tsx`):** Every incoming event invalidates the affected TanStack Query caches across all 10 screens via `resolveRealtimeInvalidations`, surfaces accessible auto-dismissing toast alerts (`aria-live="polite"`) and an interactive **Live Activity** bell & popover in the header (including a **Keep toasts open** preference persisted in `localStorage` under `unbak.realtime.persistToasts`), applies live permission expansions (`profile_updated`) without logout, and immediately signs out tabs on remote revocation/deactivation (`session_revoked` / close `4401`).

## Theme

The console uses a Material 3 colour scheme seeded from teal, with Light (the default, on a white surface), Dark and System modes. The switch is in the header and on the sign-in screen; the choice is stored in `localStorage` under `unbak.theme` (see [Browser Storage](#browser-storage)).

- `src/index.css` holds the Material 3 colour roles (`--md-*`) for light and for `html[data-theme='dark']`, and remaps the Tailwind palette the screens use onto them (slate = neutrals, indigo = primary, emerald / amber / rose / sky = success / warning / error / info). Screens therefore follow the theme without `dark:` variants. New code can use the semantic utilities (`bg-surface`, `text-on-surface-variant`, `bg-primary`, `bg-secondary-container`, …).
- `src/context/ThemeContext.tsx` resolves the preference (System follows `prefers-color-scheme`) and sets `data-theme` on `<html>`; `main.tsx` applies the stored choice before the first render.
- Fonts (Roboto Flex, Roboto Mono) are bundled from `@fontsource-variable`, so the console makes no requests to font CDNs.

## Browser Storage

`localStorage` stores only non-sensitive UI preferences and never holds credentials, bearer tokens, or PHI/PII:

- `unbak.theme` (`src/context/ThemeContext.tsx`): selected theme preference (`light`, `dark`, or `system`).
- `unbak.realtime.persistToasts` (`src/context/RealtimeContext.tsx`): Live Activity **Keep toasts open** preference for toast notifications.
- `unbak.onboardingDismissed.v1:<userId>` (`src/lib/onboarding.ts`): per-user dismissal flag for the Getting Started checklist.

`sessionStorage` stores only per-user unsaved policy rule drafts and per-tab UI dismissal state (never credentials, bearer tokens, or unmasked sample values):

- `unbak.policyDraft.v1:<userId>:<policyId>` (`src/lib/policyDraftStorage.ts`): unsaved Policy Editor draft definitions, cleared on sign-out or user switch (`src/App.tsx`).
- `unbak.ui.ephemeralStorageBannerDismissed` (`src/components/AppShell.tsx`): per-tab dismissal flag (`"true"`) for `ephemeral-storage-banner`, stored in `sessionStorage` rather than `localStorage` so new browser tabs still show the ephemeral-storage notice.

Bearer tokens (`src/api/client.ts`) remain in memory only and are never written to `localStorage` or `sessionStorage`.

## API contract

The UI talks to `unbak-server`'s control-plane API, served unversioned under `/api` (pre-1.0; the OpenAPI spec is the contract).

- `src/api/openapi.json` is the server's spec. Regenerate it, and the TypeScript types, whenever the server's API changes:

  ```bash
  cargo run -p unbak-cli -- openapi --output docs/api/openapi.json
  cp docs/api/openapi.json ui/src/api/openapi.json
  (cd ui && npm run gen:api)
  ```

  Never edit `src/api/generated/schema.ts` by hand. `src/api/contract.test.ts` fails if `src/api/openapi.json` differs from `docs/api/openapi.json`.
- `API_BASE` in `src/api/client.ts` is the only place the `/api` prefix appears (a test enforces it), including `buildWsUrl('/events/ws')`.
- Every REST call goes through `apiCall(method, route, …)`. The route, method, path/query parameters, request body and response are typed from the generated schema, so calling an endpoint the server does not serve does not compile. The MSW handlers in `src/mocks/handlers.ts` are registered the same way and execute real `@noble/post-quantum` ML-KEM-768 decapsulation and ML-DSA-65 signing in mock mode.
- `useSystemStatus` calls `GET /api/system/status` directly, `useRuns` calls `GET /api/runs` directly, `usePolicyVersionSummaries` calls `GET /api/policies/{id}/versions` with `include_definition: false`, `useApprovalQueue` calls `GET /api/approvals/queue` directly (`src/api/hooks.ts`), and `useGovernanceStageReadiness` (`src/lib/governanceStages.ts`) calls `GET /api/governance/readiness` directly and exposes `hasApprover`. `SnapshotPicker` (`src/components/SnapshotPicker.tsx`) reads `Connection.latest_snapshot_id` for one-hop snapshot selection. Where the server has no single composite endpoint for a view, the UI composes existing ones: snapshots per connection and bulk review as one review call per suggestion.

## Sign-in & Post-Quantum Transport

Before transmitting any password or browser-uploaded secret (`POST /api/auth/login`, `POST /api/auth/change-password`, `POST /api/users`, `POST /api/users/{id}/reset-password`, `POST /api/keys`, or `PATCH /api/keys/{id}`), the UI (`src/lib/pqcKem.ts`, `src/lib/pqcCommon.ts`, `src/lib/secretEnvelope.ts`) fetches the server's active `ML-KEM-768` public key from `GET /api/crypto/pqc-keys`, requests a single-use challenge from `POST /api/crypto/pqc-challenge`, and seals the credential or secret via `encapsulateChallengedPassword` (`ML-KEM-768 + HKDF-SHA256 + AES-256-GCM`), binding operation, principal, and challenge into AAD as `${aadPrefix}:${challenge}` (e.g., `auth.login:${username}:${challenge}`, `auth.change-password.current:${userId}:${challenge}`, `auth.change-password.new:${userId}:${challenge}`, `users.create:${username}:${challenge}`, `users.reset-password:${userId}:${challenge}`, `keys.create:${name}:${purpose}:${challenge}`, `keys.update:${secretId}:${purpose}:${challenge}`). Zero plaintext passwords or secrets leave the browser. When creating a secret, `CreateSecretDialog` (`src/components/CreateSecretDialog.tsx`) also queries `GET /api/keys/metadata` via `useKeyMetadata` to prefill `active_kek_id`, submits `kek_id` optionally so the server defaults when blank, preserves user inputs on submission errors, and clears secret plaintext on dialog close or successful creation; when updating a secret in place (`PATCH /api/keys/{id}`), `EditSecretDialog` (`src/components/EditSecretDialog.tsx`) seals replacement secret material with `sealSecretForUpdate` using AAD `keys.update:${secretId}:${purpose}:${challenge}` and clears the write-only input on submit or close.

The server responds with an `ML-DSA-65`-signed bearer token (`unbak_pqt_...`) plus the user's effective `permissions` list. The token is kept in memory only, so a reload signs the user out, and a 401 or `session_revoked` WebSocket event returns immediately to the login screen.

With the mock API, sign in as `pat.viewer`, `alex.steward`, `morgan.approver`, `jordan.approver`, `riley.operator` or `casey.admin` with password `demo-password` (synthetic, mock-only accounts). Open two browser tabs signed in as different personas to observe live cross-tab synchronization and notifications.

## Scripts

```bash
npm ci                # Install locked dependencies
npm run gen:api       # Regenerate src/api/generated/schema.ts from src/api/openapi.json
npm run gen:api:check # Verify src/api/generated/schema.ts matches src/api/openapi.json
npm run dev           # Vite dev server with MSW mocks + cross-tab BroadcastChannel sync
npm run format        # Prettier auto-format (src/ and e2e/)
npm run format:check  # Prettier formatting check
npm run lint          # ESLint (typescript-eslint, react-hooks, jsx-a11y, prefer-object-has-own; --max-warnings 0)
npm run check:unused  # Knip unused files/exports/dependencies check (knip && knip --production via ui/knip.json; ignores src/api/generated/schema.ts, src/mocks/**, and @testOnly exports via -testOnly)
npm run typecheck     # TypeScript strict + noUncheckedIndexedAccess check
npm test              # Vitest + Testing Library + MSW single run
npm run build         # Production bundle in ui/dist/ (including bundled SharedWorker chunk)
npm run test:e2e      # 17 Playwright E2E suites in e2e/ (a11y-navigation.spec.ts, catalog-a11y.spec.ts, contrast.spec.ts, focus-scroll-padding.spec.ts, form-validation-a11y.spec.ts, governance-flows.spec.ts, modal-focus-trap.spec.ts, programmatic-focus-ring.spec.ts, realtime-sync.spec.ts, responsive.spec.ts, review-focus-status.spec.ts, router-and-drafts.spec.ts, scrollable-region-a11y.spec.ts, self-service-password-logout.spec.ts, smoke.spec.ts, text-spacing.spec.ts, user-management-pqc.spec.ts)
```

Against a running server instead of the mocks (Vite proxies `/api` including WebSocket upgrades via `ws: true` while preserving the browser `Host` header by default with `changeOrigin: false`, so same-origin `/api/events/ws` upgrades succeed on `localhost`, `127.0.0.1`, and custom local ports; set `VITE_API_PROXY_CHANGE_ORIGIN=true` only for remote HTTPS targets that require `Host` rewriting, and pass `--cors-origin http://localhost:5173 --cors-origin http://127.0.0.1:5173` on `unbak-server` when running cross-origin):

```bash
VITE_USE_MOCKS=false VITE_API_PROXY_TARGET=http://localhost:8080 npm run dev
```

The compose `ui` profile (`docker compose -f deploy/docker-compose.yml --profile app --profile ui up`) sets both variables and configures `unbak-server` with `--cors-origin http://localhost:5173` and `--cors-origin http://127.0.0.1:5173`.

## Security & Governance Invariants

- Unmasked sample values are never rendered unless the user holds `samples:unmask` and explicitly calls the audited unmask endpoint with a reason. Revealed values are dropped after two minutes, on "Re-mask", and whenever the signed-in user changes.
- Viewers receive no sample values at all (the server omits them), and real-time WebSocket events carry metadata summaries only (zero PHI/PII sample values or secrets).
- Granular permissions, custom roles, admin lockout guardrails, four-eyes approval, and lower-env validation are enforced server-side; the UI reflects them and displays server errors verbatim.
- All mock data is synthetic.
