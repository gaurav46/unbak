# Data Usage

Operators and catalog readers open **Data Usage** to inspect workspace row and byte volume across committed pipeline runs, filter by date range, pipeline, or table, and export a CSV report. A fresh live server has no committed runs, so the metrics and breakdown stay at zero.

## Sub-features

- `usage-empty-live`: On a fresh live instance, open **Data Usage** and confirm zeroed metrics plus the empty committed-run state.
- `usage-export-affordance`: Confirm **Download CSV** is available to a user with `catalog:read` (such as bootstrap `admin`).
- `usage-summary-api`: Confirm `GET /api/usage/summary` returns the same empty committed-run totals.

## How to get to it (user POV)

- **Web UI:** Click **Usage** in the navigation rail (`/usage`). Optional query params include `pipelineId`, `connectionId`, and `sinkId`. **Pipelines & Runs** also exposes a **Usage report** toolbar button.
- **REST API:** `GET /api/usage/summary` and `GET /api/usage/export`. Both require `catalog:read`.

## Driving it with Playwright and curl

Preconditions: Live instance started with `.cursor/skills/verify-unbak/scripts/launch.sh` (`--mode live`), `doctor.sh "$STATE_FILE"` exited `0`, `source "$STATE_FILE"` loaded, and signed in as `admin`.

- **Open Data Usage:** Click `page.getByRole('link', { name: /data usage/i })` and assert `page.getByRole('heading', { name: /data usage/i, level: 1 })`. Wait until `Loading Data Usage…` or `Loading screen…` is gone, then assert the in-screen `page.getByRole('heading', { name: 'Data Usage', level: 2 })`. The shell `h1` can render before the metrics load.
- **Confirm empty live state:** Assert `page.getByText(/no committed runs in this date range/i)` and `page.getByRole('button', { name: /download csv/i })` are visible. Capture `${PROOF_DIR}/data-usage-empty.png`. Observable result: a new live server has zero committed pipeline runs, so rows read, rows written, data written, and committed runs stay at zero.
- **Cross-check via API:** Authenticate as `admin` and run:
  ```bash
  ADMIN_TOKEN="$(jq -n --arg p "$(cat "$ADMIN_PW_FILE")" '{username:"admin",password:$p}' \
    | curl -fsS -H 'content-type: application/json' -d @- "${SERVER_URL}/api/auth/login" | jq -r '.access_token')"
  curl -fsS -H "Authorization: Bearer ${ADMIN_TOKEN}" "${SERVER_URL}/api/usage/summary" \
    | tee "${PROOF_DIR}/api-usage-summary.json" \
    | jq -e '.total_runs == 0 and .rows_in == 0 and .rows_out == 0 and .bytes_written == 0'
  ```
  Observable result: HTTP `200` with empty committed-run totals.

## Gotchas

- **Permission gate:** Users without `catalog:read` see a permission notice instead of usage metrics.
- **Committed runs only:** The default summary excludes non-committed runs. Live runnable pipelines need a worker, an approved policy, and a sink; this playbook verifies the empty live surface.
- **Nav accessible name:** The rail shows **Usage**; the accessible name is **Data Usage**.
