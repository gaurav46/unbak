---
name: verify-unbak
description: Verify changes to unbak end-to-end across its Governance Console web UI (React/Vite), control-plane REST/WebSocket API (unbak-server), and offline CLI (unbak). Reach for this skill mid-task or before opening a PR to launch an isolated disposable instance, run a read-only doctor check, drive real user workflows, capture durable proof artifacts, and tear down cleanly.
---

# Verify `unbak`

Project-local verification skill for `gaurav46/unbak`. Use this whenever you need to prove a change works against the real running application — not just unit tests — across `unbak`'s three primary user-facing surfaces:

1. **Governance Console Web UI** (`ui/`, React 19 + TypeScript + Vite 8, 14 authenticated screens including **Data Usage** and **Account Settings**, plus `LoginScreen` and the public `/auth/oidc/callback` SSO callback, browser `ML-KEM-768` credential encapsulation and `ML-DSA-65` client-side audit verification).
2. **Control-Plane HTTP/WebSocket API** (`unbak-server`, Axum REST API under `/api` + `GET /api/events/ws`, in-memory `InMemoryStore` with `UNBAK_KEK_FILE` envelope encryption and `ML-DSA-65` signed bearer tokens & audit chain).
3. **Offline and remote CLI** (`unbak` from `crates/unbak-cli`, stable `--json` v1 envelope for local `catalog --demo`, `plan --demo`, `run --demo`, `verify`, `openapi`, and `lake views`, plus remote `auth`, `connections`, `sinks`, `policies`, `pipelines`, `runs`, `keys`, and `system` against a live `unbak-server`).

> **Data safety invariant (ADR 0009):** Use only synthetic data and throwaway dev-only keys/passwords generated inside the disposable scratch directory. Never point verification at real `.bak` backups, real databases, or real credentials.

---

## Launch

### Recommended: helper script (isolated ports + empty disposable data dir)

`unbak-server` stores runtime state in memory (`InMemoryStore`), so launching from an empty disposable scratch directory (`/tmp/unbak-verify-<run_id>/`) with fresh throwaway secrets (`kek.json` mode `0400`, `admin-password` and `approver-password` mode `0600`, and empty `backups/` dir) gives a clean, reproducible instance with zero database migrations required.

```bash
# 1. Live full-stack mode (default): builds & launches unbak-server + Vite UI (VITE_USE_MOCKS=false)
.cursor/skills/verify-unbak/scripts/launch.sh

# 2. Live API/CLI-only mode (skips Vite UI):
.cursor/skills/verify-unbak/scripts/launch.sh --skip-ui

# 3. Standalone Mock UI mode (Vite UI with MSW synthetic fixtures — no cargo build required;
#    use for seeded multi-screen flows like 1,040-column catalog, classification queue, and pre-seeded v2/v3 approvals):
.cursor/skills/verify-unbak/scripts/launch.sh --mode mock
```

`launch.sh` prints `STATE_FILE`, `SCRATCH_DIR`, `PROOF_DIR`, `SERVER_URL`, and `UI_URL`. Capture `STATE_FILE` in your shell (`source "$STATE_FILE"`) for Doctor, Drive, and Cleanup.

### Manual equivalent (without helper)

```bash
# Build server & CLI binaries
cargo build --locked -p unbak-server -p unbak-cli

# Ensure UI dependencies are installed once
(cd ui && npm ci)

# Create isolated scratch dir and separate proof dir
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-manual"
SCRATCH_DIR="/tmp/unbak-verify-${RUN_ID}"
PROOF_DIR="/tmp/unbak-proof-${RUN_ID}"
mkdir -p "${SCRATCH_DIR}/backups" "${PROOF_DIR}" && chmod 0700 "${SCRATCH_DIR}"

DEV_KEK_B64="$(openssl rand -base64 32)"
printf '{"active_kek_id":"verify-kek-01","keys":{"verify-kek-01":"%s"}}\n' "$DEV_KEK_B64" > "${SCRATCH_DIR}/kek.json"
chmod 0400 "${SCRATCH_DIR}/kek.json"
openssl rand -base64 18 > "${SCRATCH_DIR}/admin-password" && chmod 0600 "${SCRATCH_DIR}/admin-password"
openssl rand -base64 18 > "${SCRATCH_DIR}/approver-password" && chmod 0600 "${SCRATCH_DIR}/approver-password"

# Start unbak-server on an isolated loopback port (example: 18080)
UNBAK_KEK_FILE="${SCRATCH_DIR}/kek.json" RUST_LOG=unbak_server=info \
  ./target/debug/unbak-server \
    --bind 127.0.0.1:18080 \
    --bootstrap-admin-user admin \
    --bootstrap-admin-password-file "${SCRATCH_DIR}/admin-password" \
    --bootstrap-approver-user approver \
    --bootstrap-approver-password-file "${SCRATCH_DIR}/approver-password" \
    --allowed-backup-dir "${SCRATCH_DIR}/backups" \
    --cors-origin http://127.0.0.1:15173 \
    --cors-origin http://localhost:15173 &
SERVER_PID=$!

# Start Vite UI pointing at unbak-server (example: 15173)
(cd ui && VITE_USE_MOCKS=false VITE_API_PROXY_TARGET=http://127.0.0.1:18080 \
  exec ./node_modules/.bin/vite --host 127.0.0.1 --port 15173 --strictPort) &
UI_PID=$!
```

### Readiness criteria (genuinely ready, not just listening)

- **`unbak-server`:**
  1. `GET ${SERVER_URL}/healthz` returns HTTP `200`.
  2. `GET ${SERVER_URL}/api/crypto/pqc-keys` returns JSON with non-empty `.credential_kem.key_id`, `.audit_signing.key_id`, and `.token_signing.key_id`.
  3. `POST ${SERVER_URL}/api/auth/login` with the bootstrapped `admin` password file returns HTTP `200` and an `ML-DSA-65`-signed `unbak_pqt_...` bearer token.
- **Governance Console UI:**
  1. `GET ${UI_URL}/` returns HTTP `200` containing `<div id="root">`.
  2. In `live` mode, `GET ${UI_URL}/api/crypto/pqc-keys` proxies through Vite and returns the exact same `.credential_kem.key_id` as `${SERVER_URL}/api/crypto/pqc-keys`.

### Isolation rules

- **Isolated ports and dirs:** Each run allocates its own free loopback ports (`SERVER_PORT`, `UI_PORT`), its own `SCRATCH_DIR` (`/tmp/unbak-verify-<run_id>`), and its own `PROOF_DIR` (`/tmp/unbak-proof-<run_id>`).
- **Never share ports or reuse a developer's `:8080` / `:5173` stack:** `launch.sh` uses `--strictPort` on Vite and auto-selects free ephemeral ports by default. If a requested port is already bound, startup fails closed rather than double-driving an existing instance.
- **One Vite UI per checkout:** Vite's command lock rejects a second UI from the same `ui/` directory even on a free port. Tear down an existing live or mock UI with `cleanup.sh` before launching another UI. A `--skip-ui` live API/CLI instance can still run beside a UI.
- **Secure context requirement:** Browser sign-in (`ML-KEM-768` via `crypto.subtle`) requires `http://127.0.0.1:<port>` or `http://localhost:<port>` (or HTTPS). Never drive the UI over a non-loopback plain HTTP IP.

---

## Doctor

Run the read-only doctor check before driving any feature:

```bash
.cursor/skills/verify-unbak/scripts/doctor.sh "$STATE_FILE"
```

Doctor performs zero destructive mutations and verifies:
1. `PROOF_DIR` exists, is writable, and is outside `SCRATCH_DIR`.
2. Recorded `SERVER_PID` (in `live` mode) and `UI_PID` (when UI is launched) are alive and match expected processes.
3. Bound ports are owned by the recorded PIDs (via `ss -tlnp` when available).
4. `unbak-server --version` and `unbak --version` binaries exist and execute.
5. `GET ${SERVER_URL}/healthz` returns `200` and `GET ${SERVER_URL}/api/crypto/pqc-keys` exposes active `credential_kem`, `audit_signing`, and `token_signing` key IDs.
6. `POST ${SERVER_URL}/api/auth/login` with `${ADMIN_PW_FILE}` issues an `unbak_pqt_` token, and `GET ${SERVER_URL}/api/audit/verify` returns `{"chain_valid": true, "pqc_signatures_valid": true}`.
7. `GET ${UI_URL}/` serves `#root`, and in `live` mode `GET ${UI_URL}/api/crypto/pqc-keys` matches `unbak-server`'s active KEM key ID.

Do not drive the instance if `doctor.sh` exits non-zero.

---

## Drive

See [features/README.md](features/README.md) for the full feature map and step-by-step feature scripts. Below are the concrete harness recipes grounded in this repository's real selectors, routes, endpoints, and CLI flags.

### 1. Web UI (Playwright / Headless Chromium)

Prefer stable ARIA roles, accessible names, labels, and route paths (defined in `ui/src/lib/router.ts` and `ui/src/lib/screenMeta.ts`):

- **Routes:** `/connections`, `/catalog`, `/classifications`, `/policies`, `/presets`, `/approvals`, `/pipelines`, `/usage`, `/keys`, `/users`, `/alerts`, `/security`, `/system`, `/account`. Public unauthenticated paths include `/invite/:token`, `/reset-password/:token`, and `/auth/oidc/callback`.
- **Lazy-load wait:** After navigation, wait until the screen-specific status (`Loading ${screen label}…`, for example `Loading Keys & Secrets…`) or the generic `Loading screen…` is gone before asserting body content. `AuthenticatedWorkspace` passes the active screen into `ScreenLoadingFallback`.
- **Sign-in (`LoginScreen`):**
  - Wait for encrypted sign-in banner: `page.getByText(/encrypted sign-in active/i)`
  - Fill `page.getByLabel('Username')` and `page.getByLabel('Password')`
  - Click `page.getByRole('button', { name: /^sign in$/i })`
  - Assert signed-in header region: `page.getByRole('region', { name: /signed-in user/i })`
- **Navigation rail links:** `page.getByRole('link', { name: /connections & snapshots|catalog explorer|classification queue|policy editor|transform presets|approvals|pipelines & runs|data usage|keys & secrets|users & access|alerts & webhooks|audit log|system status/i })`. Accessible names include the full screen label even when the rail shows a short label such as **Presets** or **Usage**. On Catalog Explorer, prefer `classification queue` over `/classification/i`: seeded classification badges expose names such as `Public: review registry_id`.
- **Sign out:** open the account menu with `page.getByRole('region', { name: /signed-in user/i }).getByRole('button', { name: /account menu$/i })`, then click `page.getByRole('menu', { name: /^account menu$/i }).getByRole('menuitem', { name: /sign out/i })` → verify `page.getByRole('heading', { name: /sign in to unbak/i })`. Desktop has no standalone header **Sign out** button.
- **Running a targeted Playwright verification script against a live or mock instance:**
  Use `ui/node_modules/playwright-core` (or `@playwright/test`) from `ui/` with `executablePath` auto-resolved to `/usr/bin/google-chrome` or `~/.cache/ms-playwright` Chromium (never run `npx playwright install` in offline/pre-provisioned sandboxes).

### 2. Control-Plane REST API (`curl` + `jq`)

Always read passwords from the disposable password files (never hardcode or echo secrets in command lines):

```bash
source "$STATE_FILE"

# Authenticate as bootstrap admin (or approver using $APPROVER_PW_FILE)
ADMIN_TOKEN="$(jq -n --arg p "$(cat "$ADMIN_PW_FILE")" '{username:"admin",password:$p}' \
  | curl -fsS -H 'content-type: application/json' -d @- "${SERVER_URL}/api/auth/login" \
  | jq -r '.access_token')"

# Register a synthetic source connection
curl -fsS -H "Authorization: Bearer ${ADMIN_TOKEN}" -H 'content-type: application/json' \
  -d '{"name":"verify-mssql-source","kind":"mssql-bak","config":{"uri":"gs://synthetic-backups/clinical/"}}' \
  "${SERVER_URL}/api/connections" | jq .

# Verify server-side SHA-256 + ML-DSA-65 audit chain
curl -fsS -H "Authorization: Bearer ${ADMIN_TOKEN}" "${SERVER_URL}/api/audit/verify" | jq .
```

### 3. Offline CLI (`unbak --json`)

```bash
source "$STATE_FILE"

# Synthetic catalog and dry-run read plan (schema_version = "1")
"${CLI_BIN}" --json catalog --demo --source mssql-bak
"${CLI_BIN}" --json plan --demo --source mssql-bak --table dbo.patients --columns patient_id,status --partitions 4

# Synthetic partitioned execution under bounded ByteBudget
"${CLI_BIN}" --json run --demo --source mssql-bak --table dbo.patients --columns patient_id,status --workers 2 --partitions 4

# Verify an exported audit log JSON file from the live server.
# GET /api/audit is a paged list (default limit 100). Request a full page and
# confirm has_more is false, or use GET /api/audit/export?format=json.
curl -fsS -H "Authorization: Bearer ${ADMIN_TOKEN}" "${SERVER_URL}/api/audit?limit=500" > "${SCRATCH_DIR}/audit.json"
jq -e '.has_more == false' "${SCRATCH_DIR}/audit.json"
"${CLI_BIN}" --json verify --audit-file "${SCRATCH_DIR}/audit.json"

# Remote CLI against the live server. Pass the token via UNBAK_TOKEN from the
# disposable login response; never echo it or write it into PROOF_DIR.
UNBAK_SERVER_URL="${SERVER_URL}" UNBAK_TOKEN="${ADMIN_TOKEN}" \
  "${CLI_BIN}" --json system status
```

---

## Evidence

Write all durable proof artifacts to `$PROOF_DIR` (created outside `$SCRATCH_DIR`, default `/tmp/unbak-proof-<run_id>/`). **Never commit proof artifacts or scratch files to git.**

### What to capture
- **Web UI proofs:** Full-page or viewport PNG screenshots (`${PROOF_DIR}/01-login-encrypted.png`, `${PROOF_DIR}/02-connections-created.png`, `${PROOF_DIR}/03-security-audit-verified.png`, etc.) showing both the user action result and observable state, inspected visually before finalizing.
- **API proofs:** Redacted JSON responses (never containing `access_token`, passwords, or KEK material) such as `${PROOF_DIR}/api-connection.json` and `${PROOF_DIR}/api-audit-verify.json`.
- **CLI proofs:** Raw `--json` envelopes (`${PROOF_DIR}/cli-plan.json`, `${PROOF_DIR}/cli-run.json`, `${PROOF_DIR}/cli-verify-audit.json`) confirming `schema_version: "1"` and the expected `command` and `data` fields.
- **Doctor output:** Save `${PROOF_DIR}/doctor.txt` so reviewers can see the exact pre-drive readiness check.

### Proof standards
- **Real user paths only:** Drive the real UI forms/buttons, real HTTP endpoints, and real CLI flags. Do not call internal React state setters, bypass auth, or add test-only endpoints.
- **Action + resulting state + side effect:** Prove not only that a button clicked or returned `200`, but that the resulting state rendered in the UI and persisted in the server's store/audit log (e.g., visible in `GET /api/connections` and recorded in `GET /api/audit` + verified by `GET /api/audit/verify`).
- **Zero secrets in proofs:** Strip or omit `access_token`, `password`, and `kek` fields before writing any JSON artifact.

---

## Cleanup

Tear down after every verification run (including failed runs):

```bash
.cursor/skills/verify-unbak/scripts/cleanup.sh "$STATE_FILE"
```

Cleanup rules enforced by `cleanup.sh`:
1. Sends `SIGTERM` (then `SIGKILL` after 5s if needed) **only** to the exact `UI_PID` and `SERVER_PID` recorded in `state.env`. Never runs `pkill`, `killall`, or kills by process name.
2. Deletes only `SCRATCH_DIR` (`/tmp/unbak-verify-<run_id>`) containing disposable secrets, logs, and `state.env`.
3. Refuses to touch `PROOF_DIR` and prints the count of preserved proof files after cleanup.

Verify post-cleanup:
```bash
ls -la "$PROOF_DIR"
```

---

## Helpers

All helper scripts live under `.cursor/skills/verify-unbak/scripts/` and are executable (`chmod +x`):

| Script | Invocation | Purpose |
|---|---|---|
| [scripts/launch.sh](scripts/launch.sh) | `.cursor/skills/verify-unbak/scripts/launch.sh [--mode live\|mock] [--skip-ui] [--no-build] [--server-port N] [--ui-port N] [--proof-dir DIR]` | Provisions empty disposable scratch dir, generates throwaway `0400` KEK & `0600` bootstrap passwords, builds/starts `unbak-server` and/or Vite UI on free isolated ports, waits for readiness, writes `state.env`. |
| [scripts/doctor.sh](scripts/doctor.sh) | `.cursor/skills/verify-unbak/scripts/doctor.sh <state.env>` | Read-only check verifying PID liveness, port ownership, binary versions, `/healthz`, `/api/crypto/pqc-keys`, bootstrap login, `/api/audit/verify`, UI HTML & `/api` proxy parity, and `PROOF_DIR` isolation. |
| [scripts/cleanup.sh](scripts/cleanup.sh) | `.cursor/skills/verify-unbak/scripts/cleanup.sh <state.env>` | PID-scoped teardown (`SIGTERM` -> `SIGKILL`), removes `SCRATCH_DIR`, preserves and confirms `PROOF_DIR`. |

## Feature Map

See [features/README.md](features/README.md) for the indexed user-facing feature playbooks:
- [features/auth-and-pqc-security.md](features/auth-and-pqc-security.md)
- [features/connections-and-catalog.md](features/connections-and-catalog.md)
- [features/classification-queue.md](features/classification-queue.md)
- [features/policies-and-four-eyes-approvals.md](features/policies-and-four-eyes-approvals.md)
- [features/transform-presets.md](features/transform-presets.md)
- [features/pipelines-and-runs.md](features/pipelines-and-runs.md)
- [features/data-usage.md](features/data-usage.md)
- [features/cli-plan-run-verify.md](features/cli-plan-run-verify.md)
