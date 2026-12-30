# Source Connections, Sinks & Catalog Explorer

Operators and administrators register backup or database source connections (`mssql-bak`, `postgres`) and target sinks (`clickhouse`, `iceberg`), verify validation feedback on malformed inputs, confirm persistence in the control plane, and inspect discovered snapshots, schemas, tables, and virtualized wide column grids in **Catalog Explorer**.

## Sub-features

- `register-source-validation`: Submit an invalid `mssql-bak` URI in the **Register source connection** form and confirm structured inline validation rejects it.
- `register-source-success`: Register a valid synthetic `mssql-bak` source connection and confirm it renders in **Connections & Snapshots** and persists in `GET /api/connections`.
- `register-sink-success`: Register a synthetic `iceberg` or `clickhouse` target sink and confirm it renders and persists in `GET /api/sinks`.
- `catalog-wide-grid`: Open **Catalog Explorer** (in `--mode mock` with seeded snapshots) and inspect the 1,040-column virtualized `WideClinicalRegistry` table.

## How to get to it (user POV)

- **Web UI Connections & Snapshots:** Default landing screen after sign-in for roles with `connections:manage` (`admin` and `operator`; `approver`, `data_steward`, and `viewer` land on `/approvals`, `/classifications`, and `/catalog`, respectively), or click **Connections & Snapshots** in the navigation rail (`/connections`).
- **Web UI Catalog Explorer:** Click **Catalog Explorer** in the navigation rail (`/catalog`), or click a snapshot card's inspect action from **Connections & Snapshots**.
- **REST API:** `GET /api/connections`, `POST /api/connections`, `PATCH /api/connections/{id}`, `DELETE /api/connections/{id}`, `GET /api/sinks`, `POST /api/sinks`, `GET /api/connections/{id}/snapshots`.

## Driving it with Playwright and curl

Preconditions: Live instance started with `.cursor/skills/verify-unbak/scripts/launch.sh` (`--mode live`), `doctor.sh "$STATE_FILE"` exited `0`, `source "$STATE_FILE"` loaded, and signed in to `${UI_URL}` as `admin` (holds `connections:manage`).

- **Trigger validation error on invalid backup URI:** On `/connections`, click `page.getByRole('button', { name: /add source/i }).first()`, locate `const connForm = page.getByRole('form', { name: /register source connection/i })`, fill `connForm.getByLabel(/connection name/i)` with `verify-clinical-archive`, fill `connForm.getByLabel(/backup uri/i)` with `http://invalid-scheme`, and click `connForm.getByRole('button', { name: /save source connection/i })`. Observable result: `connForm.getByRole('alert')` displays a validation error (`/backup uri must start with/i`) and no connection is created.
- **Register valid synthetic source connection:** Replace `connForm.getByLabel(/backup uri/i)` with `gs://synthetic-backups/clinical/` and click `connForm.getByRole('button', { name: /save source connection/i })`. Capture `${PROOF_DIR}/connections-source-created.png`. Observable result: `verify-clinical-archive` appears on **Connections & Snapshots**.
- **Confirm the source card is visible:** Assert `page.getByRole('region', { name: /source connections/i }).getByRole('button', { name: 'verify-clinical-archive', exact: true })`. The source card name is a selectable button, not a heading. Without `exact: true`, the same locator also matches **Test**, **Edit**, and **Delete** buttons whose accessible names include the connection name. `getByRole('heading', { name: 'verify-clinical-archive' })` matches the **Discovered Snapshots** group `h3` for that connection, and `getByText` is not unique.
- **Confirm control-plane persistence via API:** Run:
  ```bash
  ADMIN_TOKEN="$(jq -n --arg p "$(cat "$ADMIN_PW_FILE")" '{username:"admin",password:$p}' \
    | curl -fsS -H 'content-type: application/json' -d @- "${SERVER_URL}/api/auth/login" | jq -r '.access_token')"
  curl -fsS -H "Authorization: Bearer ${ADMIN_TOKEN}" "${SERVER_URL}/api/connections" \
    | tee "${PROOF_DIR}/api-connections.json" | jq -e 'any(.[]; .name == "verify-clinical-archive")'
  ```
  Observable result: `GET /api/connections` includes `verify-clinical-archive` with `kind: "mssql-bak"`.
- **Register synthetic target sink:** After a source exists, the onboarding **Next step** strip also exposes **Add Sink**. Click `page.getByRole('region', { name: /target sinks/i }).getByRole('button', { name: /add sink/i })` (unscoped `/add sink/i` matches two buttons). Locate `const sinkForm = page.getByRole('form', { name: /register target sink/i })`, fill `sinkForm.getByLabel(/sink name/i)` with `iceberg-verify-lake`, select `iceberg` in `sinkForm.getByLabel(/sink engine/i)`, fill `sinkForm.getByLabel(/object store url/i)` with `s3://synthetic-verify/iceberg/`, fill `sinkForm.getByLabel(/^namespace$/i)` with `verify_lake`, and click `sinkForm.getByRole('button', { name: /save sink/i })`. Observable result: `page.getByRole('region', { name: /target sinks/i }).getByRole('button', { name: 'iceberg-verify-lake', exact: true })` is visible (the sink card title is not a heading) and the sink appears in `GET /api/sinks`.
- **Drive seeded 1,040-column Catalog Explorer (mock mode):** On a `--mode mock` instance signed in as `alex.steward` / `demo-password`, click `page.getByRole('link', { name: /catalog explorer/i })`, click `page.getByRole('button', { name: /WideClinicalRegistry/ })`, and assert `await expect(page.getByText(/showing 1,040 of 1,040 columns/i)).toBeVisible()`. Observable result: virtualized column grid renders all 1,040 columns smoothly.

## Gotchas

- **Empty catalog in fresh live mode:** A brand-new `unbak-server` starts with zero snapshots in `InMemoryStore`. Live snapshot discovery requires a running `unbak-worker` and a `.bak` file inside `--allowed-backup-dir`. **Load Sample Dataset** can seed a small live catalog, but it does not include `WideClinicalRegistry`. Use `--mode mock` when verifying the seeded 1,040-column `CatalogExplorerScreen` UI without a worker/backup file. After opening **Catalog Explorer**, wait until `Loading Catalog Explorer…` or `Loading screen…` is gone. On the seeded catalog, `/classification/i` matches many in-grid classification links; use `/classification queue/i` for the nav rail.
- **Path traversal & absolute path restrictions:** `POST /api/connections` rejects `..`, backslashes, and absolute `file:///` paths outside `--allowed-backup-dir` with HTTP `422`.
- **SSRF loopback block on test probes:** Control-plane test probes (`POST /api/connections/test`) block `127.0.0.1` / `localhost` by default unless `unbak-server` is started with dev-only `--probe-allow-loopback`.
