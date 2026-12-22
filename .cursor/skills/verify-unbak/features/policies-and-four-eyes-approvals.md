# Deny-by-Default Policies & Four-Eyes Approvals

Data stewards author deny-by-default de-identification policies (`lower-env` or `prod-analytics`) with per-column transforms (`tokenize`, `date_shift`, `null`, `fake`, `redact`, `generalize`), submit immutable versions for review, and independent peer approvers holding `policies:approve` sign off under server-enforced four-eyes dual control (`author_id != approver_id`).

## Sub-features

- `lower-env-guard`: Reject a `lower-env` policy attempting `keep` on a `phi.direct` or `secret` column with HTTP `400`/`422`.
- `policy-draft-and-submit`: Create a valid policy and submit version 1 into `in_review` as the bootstrap `admin` (holds `policies:author`).
- `four-eyes-self-block`: Verify that an author cannot approve their own policy version (HTTP `403` in API; Approve button disabled in UI).
- `four-eyes-peer-approve`: Authenticate as the independent bootstrap `approver` (holds `policies:approve`) and approve the peer-authored version with an audit comment.

## How to get to it (user POV)

- **Web UI Policy Editor:** Click **Policy Editor** in the navigation rail (`/policies`).
- **Web UI Approvals (Four-Eyes):** Click **Approvals (Four-Eyes)** in the navigation rail (`/approvals`).
- **REST API:** `POST /api/policies`, `POST /api/policies/{id}/versions`, `POST /api/policies/{id}/versions/{version_id}/submit`, `GET /api/approvals/queue`, `POST /api/policies/{id}/versions/{version_id}/approve`.

## Driving it with curl and Playwright

Preconditions: Live instance started with `.cursor/skills/verify-unbak/scripts/launch.sh` (`--mode live`), `doctor.sh "$STATE_FILE"` exited `0`, `source "$STATE_FILE"` loaded, and a source connection + target sink already registered (see [connections-and-catalog.md](connections-and-catalog.md)).

- **Authenticate as author (`admin`) and peer approver (`approver`):** Run:
  ```bash
  ADMIN_TOKEN="$(jq -n --arg p "$(cat "$ADMIN_PW_FILE")" '{username:"admin",password:$p}' \
    | curl -fsS -H 'content-type: application/json' -d @- "${SERVER_URL}/api/auth/login" | jq -r '.access_token')"
  APPROVER_TOKEN="$(jq -n --arg p "$(cat "$APPROVER_PW_FILE")" '{username:"approver",password:$p}' \
    | curl -fsS -H 'content-type: application/json' -d @- "${SERVER_URL}/api/auth/login" | jq -r '.access_token')"
  ```
  Observable result: both tokens start with `unbak_pqt_` and represent distinct principals (`admin` has `policies:author` without `policies:approve`; `approver` has `policies:approve` without `policies:author`).
- **Create a lower-env policy and test lower-env guard:** Create a policy via `POST ${SERVER_URL}/api/policies` bound to the registered `connection_id` and `sink_id`, then attempt to save a version with `action: "keep"` on a column classified `phi.direct` via `POST ${SERVER_URL}/api/policies/{id}/versions`. Observable result: server rejects the unsafe lower-env policy with HTTP `400` or `422` citing the forbidden `keep` action on `phi.direct`.
- **Save a compliant policy version and submit for review:** Post a valid `lower-env` policy version (e.g., `tokenize` on `phi.direct` with `entity_type: "patient"` and `key_ref`) to `POST ${SERVER_URL}/api/policies/{id}/versions`, then call `POST ${SERVER_URL}/api/policies/{id}/versions/{version_id}/submit` as `admin`. Observable result: version transitions to `in_review` and appears in `GET ${SERVER_URL}/api/approvals/queue`.
- **Verify self-approval is blocked:** Attempt `POST ${SERVER_URL}/api/policies/{id}/versions/{version_id}/approve` using `ADMIN_TOKEN`. Observable result: server refuses with HTTP `403 Forbidden`.
- **Complete four-eyes peer approval:** Call `POST ${SERVER_URL}/api/policies/{id}/versions/{version_id}/approve` using `APPROVER_TOKEN` with `{"comment":"Four-eyes verification sign-off"}` and save the response to `${PROOF_DIR}/api-policy-approved.json`. Observable result: version state becomes `approved`, `approved_by` matches `approver`, and `GET /api/audit/verify` remains `chain_valid: true` and `pqc_signatures_valid: true`.
- **Verify seeded four-eyes UI flow (mock mode):** On a `--mode mock` instance, sign in as `morgan.approver` / `demo-password`, click `page.getByRole('link', { name: /approvals/i })`, assert `page.getByRole('article', { name: /approval review for Claims Sandbox Subset version 2/i }).getByRole('button', { name: /approve policy v2/i })` is disabled (self-authored), then fill `/review comment/i` on `Lower-Env Clinical De-ID version 3`, click `Approve policy v3` and `Confirm approve v3`, and assert `Approved` badge is visible.

## Gotchas

- **Bootstrap separation of duties is strict:** `unbak-server` intentionally provisions `admin` without `policies:approve` and `approver` without `policies:author`. Both `--bootstrap-admin-*` and `--bootstrap-approver-*` (configured automatically by `launch.sh`) are required to drive four-eyes approval end-to-end.
- **Approved versions are immutable:** Once approved, a policy version cannot be edited; further changes create a new draft version, and approving a newer version automatically retires the previously approved version.
- **Policy-pipeline binding check:** Pipelines bound to a policy must match its `connection_id`, `sink_id`, and `target_mode`, and cannot start runs against a retired version.
