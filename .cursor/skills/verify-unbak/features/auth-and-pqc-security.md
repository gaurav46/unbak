# Encrypted Auth, RBAC & PQC Security Audit

Users sign in to the `unbak` Governance Console using browser-side NIST FIPS 203 `ML-KEM-768` credential encapsulation so plaintext passwords never leave the browser, receive an `ML-DSA-65`-signed bearer token (`unbak_pqt_...`), manage personal API tokens or RBAC roles, and independently verify the tamper-evident audit log: the server checks the full SHA-256 + `ML-DSA-65` chain, and the browser checks `ML-DSA-65` signatures on the currently loaded audit page.

## Sub-features

- `pqc-login`: Sign in on `LoginScreen` with `ML-KEM-768` envelope encryption and confirm the signed-in user region renders with effective roles.
- `pqc-key-posture`: Inspect active `ML-KEM-768` credential KEM and `ML-DSA-65` audit/token signing keys on **Keys & Secrets** (**Post-Quantum Keys** tab).
- `audit-verify-browser`: Trigger independent client-side `ML-DSA-65` signature verification on the tabless **Audit Log** screen for the loaded page and confirm zero invalid entries.
- `audit-verify-api`: Confirm server-side full-chain verification via `GET /api/audit/verify`. List a page with `GET /api/audit`; download a full JSON export with `GET /api/audit/export?format=json`.
- `sign-out`: Open the header account menu, choose **Sign out**, and confirm the session ends and returns to `LoginScreen`.

## How to get to it (user POV)

- **Web UI Login:** Navigate to `${UI_URL}/`. Unauthenticated visitors land on `LoginScreen`, except `/invite/:token`, `/reset-password/:token`, and `/auth/oidc/callback`, which render the public activation, password-reset, and SSO callback screens. **Create account** appears on `LoginScreen` only when signup is enabled and SSO is not required.
- **Web UI Keys & Secrets (Post-Quantum Keys):** Click the navigation rail link **Keys & Secrets** (`/keys`) and select the **Post-Quantum Keys** tab, or open `/keys?tab=pqc` directly.
- **Web UI Audit Log:** Click the navigation rail link **Audit Log** (`/security`, also accessible via the `/audit` alias).
- **Web UI Users & Access / Account:** Click **Users & Access** (`/users`), or open the header account menu and choose **Account & API Tokens** to reach **Account Settings** (`/account`).
- **REST API:** `GET /api/crypto/pqc-keys`, `POST /api/crypto/pqc-challenge`, `POST /api/auth/login`, `GET /api/audit`, `GET /api/audit/export`, `GET /api/audit/verify`, `POST /api/auth/logout`. OIDC status is `GET /api/auth/oidc/status`.
- **Web UI SSO callback:** Open `${UI_URL}/auth/oidc/callback` with no `code`. The public **Single Sign-On** screen reports that the authorization code is missing.

## Driving it with Playwright and curl

Preconditions: Live instance started with `.cursor/skills/verify-unbak/scripts/launch.sh` (`--mode live`), `doctor.sh "$STATE_FILE"` exited `0`, and `source "$STATE_FILE"` loaded `UI_URL`, `SERVER_URL`, `ADMIN_PW_FILE`, and `PROOF_DIR`.

- **Verify encrypted login readiness:** Load `${UI_URL}/` in Playwright and assert `await expect(page.getByText(/encrypted sign-in active/i)).toBeVisible()`. Observable result: emerald security status banner confirms `ML-KEM-768` public key was fetched from `unbak-server` via Vite proxy.
- **Sign in as bootstrap admin:** Fill `page.getByLabel('Username')` with `admin`, fill `page.getByLabel('Password')` with the trimmed contents of `$ADMIN_PW_FILE`, click `page.getByRole('button', { name: /^sign in$/i })`, and assert `await expect(page.getByRole('region', { name: /signed-in user/i })).toContainText('admin')`. Observable result: POST `/api/auth/login` sends `pqc_encrypted_password` (no `password` field), returns an `unbak_pqt_` token, and loads **Connections & Snapshots**.
- **Inspect PQC keys in UI:** Click `page.getByRole('link', { name: /keys & secrets/i })`, assert `await expect(page.getByRole('heading', { name: 'Keys & Secrets', level: 1 })).toBeVisible()`, and click `page.getByRole('tab', { name: /^post-quantum keys$/i })`. Observable result: `page.getByRole('region', { name: /active post-quantum keys/i })` lists active `ML-KEM-768` and `ML-DSA-65` key IDs matching `GET ${SERVER_URL}/api/crypto/pqc-keys`.
- **Run client-side ML-DSA-65 audit verification:** Click `page.getByRole('link', { name: /audit log/i })`, assert `await expect(page.getByRole('heading', { name: 'Audit Log', level: 1 })).toBeVisible()`, click `page.getByRole('button', { name: /verify ml-dsa-65 signatures \(client-side\)/i })`, and assert `await expect(page.getByText(/verified locally in browser/i)).toBeVisible()`. Capture `${PROOF_DIR}/security-audit-verified.png`. Observable result: the browser verifies `ML-DSA-65` signatures for the loaded audit page via `@noble/post-quantum` Web Worker. On a fresh live instance the success copy is `audit signatures verified locally in browser.`; a partial unfiltered page says `audit signatures on this page verified locally in browser (<N> total entries — use Server verify for full-chain verification).`, and a filtered view says `visible filtered audit signatures verified locally in browser (use Server verify to check the full chain).`.
- **Cross-check server-side audit chain via API:** Run:
  ```bash
  ADMIN_TOKEN="$(jq -n --arg p "$(cat "$ADMIN_PW_FILE")" '{username:"admin",password:$p}' \
    | curl -fsS -H 'content-type: application/json' -d @- "${SERVER_URL}/api/auth/login" | jq -r '.access_token')"
  curl -fsS -H "Authorization: Bearer ${ADMIN_TOKEN}" "${SERVER_URL}/api/audit/verify" \
    | tee "${PROOF_DIR}/api-audit-verify.json" | jq -e '.chain_valid == true and .pqc_signatures_valid == true and .entries_checked >= 1'
  ```
  Observable result: JSON reports `"chain_valid": true`, `"pqc_signatures_valid": true`, and `entries_checked >= 1`.
- **Sign out cleanly:** Click `page.getByRole('region', { name: /signed-in user/i }).getByRole('button', { name: /account menu$/i })`, then `page.getByRole('menu', { name: /^account menu$/i }).getByRole('menuitem', { name: /sign out/i })`, and assert `await expect(page.getByRole('heading', { name: /sign in to unbak/i })).toBeVisible()`. Observable result: the UI clears the in-memory token, best-effort calls `POST /api/auth/logout`, and returns to `LoginScreen`.
- **Open the public SSO callback without a code:** After sign-out, `page.goto(`${UI_URL}/auth/oidc/callback`)`, wait until `Loading screen…` is gone, and assert `page.getByRole('heading', { name: /single sign-on/i, level: 1 })` plus `page.getByText(/missing single sign-on authorization code/i)`. Capture `${PROOF_DIR}/oidc-callback-missing-code.png`. Observable result: the callback is public and fails closed without a `code` query param.

## Gotchas

- **Secure context required for browser Web Crypto:** `ML-KEM-768` encapsulation uses `window.crypto.subtle`, which browsers disable on non-loopback plain HTTP origins. Always open `http://127.0.0.1:<UI_PORT>` or `http://localhost:<UI_PORT>`.
- **Session tokens live in memory only:** A full browser reload (`page.reload()`) clears the in-memory `unbak_pqt_` token and returns to `LoginScreen` by design; do not expect session persistence across hard reloads.
- **Bootstrap admin vs mock accounts:** In `--mode live`, only `admin` and `approver` (with throwaway passwords in `$ADMIN_PW_FILE` / `$APPROVER_PW_FILE`) exist; mock accounts (`casey.admin` / `demo-password`) only work in `--mode mock`.
- **Desktop Sign out is a menu item:** `getByRole('button', { name: /sign out/i })` matches nothing until the account menu is open, and even then the control is a `menuitem`.
- **Wait for lazy screens:** After navigation, wait until the screen-specific status (`Loading Keys & Secrets…`, `Loading Audit Log…`, or the generic `Loading screen…`) disappears before asserting screen body content. The shell `h1` appears first.
- **Encrypted banner is async:** `Encrypted sign-in active` appears after `GET /api/crypto/pqc-keys`. Wait for that banner before filling the form; an immediate screenshot can still show the login skeleton.
- **Signup stays off unless enabled:** A bootstrap live instance does not show **Create account** unless the server reports signup enabled.
