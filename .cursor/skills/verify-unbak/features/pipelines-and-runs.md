# Pipelines & Runs

Operators create pipelines that bind a source connection, approved policy, and target sink, then dry-run, start, and inspect runs, compliance reports, and lineage.

## Sub-features

- `pipelines-empty-live`: On a fresh live instance, confirm **Pipelines & Runs** shows no pipelines and no selected run.
- `pipelines-worker-banner`: Confirm the live console warns when no `unbak-worker` is online.

## How to get to it (user POV)

- **Web UI:** Click **Pipelines** in the navigation rail (`/pipelines`). Optional query params include `pipelineId`, `runId`, and `policyId`.
- **REST API:** `GET/POST /api/pipelines`, `POST /api/pipelines/{id}/dry-run`, `POST /api/pipelines/{id}/runs`, `GET /api/runs`.

## Driving it with Playwright

Preconditions: Live instance started with `.cursor/skills/verify-unbak/scripts/launch.sh` (`--mode live`), `doctor.sh "$STATE_FILE"` exited `0`, `source "$STATE_FILE"` loaded, and signed in as `admin`.

- **Open Pipelines & Runs:** Click `page.getByRole('link', { name: /pipelines & runs/i })` and assert `page.getByRole('heading', { name: /pipelines & runs/i, level: 1 })`. Wait until `Loading Pipelines & Runs…` or `Loading screen…` is gone.
- **Confirm empty live state:** Assert `page.getByRole('heading', { name: /^pipelines$/i })`, `page.getByText(/no pipelines yet/i)`, `page.getByRole('button', { name: /new pipeline/i })`, and `page.getByText(/no run selected yet/i)` are visible. Capture `${PROOF_DIR}/pipelines-empty.png`. Observable result: a new live server has no pipelines until an approved policy is bound to a connection and sink.
- **Confirm worker warning:** Assert `page.getByText(/no active unbak-worker instances online/i)` is visible. Observable result: queued jobs wait until a worker polls the control plane.

## Gotchas

- **Approved policy required:** Creating a runnable pipeline needs a registered connection, sink, and approved policy version. See [policies-and-four-eyes-approvals.md](policies-and-four-eyes-approvals.md).
- **Mock seeded runs:** `--mode mock` includes seeded pipelines such as `clinical-lowerenv-to-clickhouse`. Use mock when verifying dry-run and committed-run UI without a worker.
- **Retired policy versions:** Approving a newer policy version retires the previous one; a pipeline still pinned to the retired version cannot start.
