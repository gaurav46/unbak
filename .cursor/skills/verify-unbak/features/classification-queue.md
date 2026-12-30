# Classification Queue

Data stewards open **Classification Queue** to review detector evidence for discovered columns, accept or reject suggestions, and manage custom rule packs. Sample values stay masked unless an Approver requests an audited unmask.

## Sub-features

- `classification-empty-live`: On a fresh live instance with no snapshot, confirm the queue empty state and **Review Queue** / **Custom Rules** tabs.
- `classification-masked-banner`: Confirm the masked-by-default banner is visible to a signed-in steward or admin.

## How to get to it (user POV)

- **Web UI:** Click **Classification** in the navigation rail (`/classifications`). Optional query params include `tab=queue|rules`, `connectionId`, `snapshotId`, `table`, and `column`.
- **REST API:** `GET /api/snapshots/{id}/classifications`, `POST /api/classifications/{id}/review`, and rule packs at `GET/POST /api/classification-rules` plus `PATCH/DELETE /api/classification-rules/{id}`.

## Driving it with Playwright

Preconditions: Live instance started with `.cursor/skills/verify-unbak/scripts/launch.sh` (`--mode live`), `doctor.sh "$STATE_FILE"` exited `0`, `source "$STATE_FILE"` loaded, and signed in as `admin`.

- **Open Classification Queue:** Click `page.getByRole('link', { name: /classification queue/i })` and assert `page.getByRole('heading', { name: /classification queue/i, level: 1 })`. Wait until `Loading Classification Queue…` or `Loading screen…` is gone. Do not use `/classification/i` after opening a seeded catalog: classification badges are also links whose names contain `classification`.
- **Confirm empty live state:** Assert `page.getByRole('tab', { name: /review queue/i })` and `page.getByRole('tab', { name: /custom rules/i })` are visible, `page.getByText(/masked by default/i)` is visible, and `page.getByText(/no snapshot selected/i)` is visible. Capture `${PROOF_DIR}/classification-empty.png`. Observable result: a new live server has no discovered snapshot, so the queue cannot list columns until discovery or **Load Sample Dataset**.

## Gotchas

- **Live discovery needs a worker:** Without `unbak-worker` and a `.bak` under `--allowed-backup-dir`, Classification Queue stays empty. Use `--mode mock` for a seeded review queue.
- **Admin holds `classifications:review`:** Bootstrap `admin` can open the queue. Unmask still requires Approver permissions.
- **Registering a source is not discovery:** After a synthetic source exists, the live queue can show that connection with **No snapshots discovered** and still **No snapshot selected**. Column suggestions need a discovered snapshot.
- **Mock review queue:** `--mode mock` as `alex.steward` / `demo-password` seeds suggestions such as `dbo.Patients.ssn` with masked samples.
