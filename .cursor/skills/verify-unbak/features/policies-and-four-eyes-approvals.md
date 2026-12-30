# Deny-by-Default Policies & Four-Eyes Approvals

Data stewards author deny-by-default de-identification policies (`lower-env` or `prod-analytics`) with per-column transforms (`tokenize`, `date_shift`, `null`, `fake`, `redact`, `generalize`), submit immutable versions for review, and independent peer approvers holding `policies:approve` sign off under server-enforced four-eyes dual control (`author_id != approver_id`).

## Sub-features

- `lower-env-guard`: Reject a `lower-env` policy attempting `keep` on a `phi.direct`, `free_text_possible_phi`, or `secret` column with HTTP `422`.
- `policy-draft-and-submit`: Create a valid policy and submit version 1 into `in_review` as the bootstrap `admin` (holds `policies:author`).
- `four-eyes-self-block`: Verify that an author cannot approve their own policy version. On a live bootstrap instance, `admin` is refused with HTTP `403` `forbidden` because that account lacks `policies:approve`. True four-eyes (`four_eyes_violation`) is proven in `--mode mock` as `morgan.approver` on a self-authored version, where **Approve Policy v2** is disabled.
- `four-eyes-peer-approve`: Authenticate as the independent bootstrap `approver` (holds `policies:approve`) and approve the peer-authored version with an audit comment.

## How to get to it (user POV)

- **Web UI Policy Editor:** Click **Policy Editor** in the navigation rail (`/policies`).
- **Web UI Approvals (Four-Eyes):** Click **Approvals** in the navigation rail (`/approvals`); the screen heading is **Approvals (Four-Eyes)**.
- **REST API:** `POST /api/policies`, `POST /api/policies/{id}/versions`, `POST /api/policies/{id}/versions/{v}/submit`, `GET /api/approvals/queue`, `POST /api/policies/{id}/versions/{v}/approve`. `{v}` is the numeric version (`1`, `2`, …), not the version UUID.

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
- **Create a lower-env policy and test lower-env guard:** Create a policy via `POST ${SERVER_URL}/api/policies` with JSON `name`, `connection_id`, `sink_id`, `environment: "lower-env"`, and `target_mode` (`"raw"` or `"lake"`). Then attempt to save a version with `action: "keep"` on a column classified `phi.direct`:
  ```bash
  curl -sS -o "${PROOF_DIR}/api-policy-keep-rejected.json" -w '%{http_code}\n' \
    -H "Authorization: Bearer ${ADMIN_TOKEN}" -H 'content-type: application/json' \
    -d '{"definition":{"tables":[{"schema_name":"dbo","table_name":"patients","columns":[{"column":"ssn","classification":"phi.direct","action":"keep"}]}]}}' \
    "${SERVER_URL}/api/policies/${POLICY_ID}/versions"
  ```
  Observable result: HTTP `422` with `error.code` `validation_error` and a message that lower-env forbids `keep` on the `phi.direct` column. Every selected `lower-env` column must include `classification`.
- **Save a compliant policy version and submit for review:** Post a valid `lower-env` policy version (`tokenize` on `phi.direct` with optional `entity_type: "patient"` and `key_name`) to `POST ${SERVER_URL}/api/policies/{id}/versions`, then call `POST ${SERVER_URL}/api/policies/{id}/versions/1/submit` as `admin` with no body. Observable result: version transitions to `in_review` and appears in `GET ${SERVER_URL}/api/approvals/queue`.
- **Verify bootstrap admin cannot approve:** Attempt `POST ${SERVER_URL}/api/policies/{id}/versions/1/approve` using `ADMIN_TOKEN` and body `{"comment":"admin approve attempt"}`. Observable result: HTTP `403` with `error.code` `forbidden` (`endpoint requires permission policies:approve`). This proves bootstrap SoD; it is not the four-eyes `author_id` check.
- **Complete four-eyes peer approval:** Call `POST ${SERVER_URL}/api/policies/{id}/versions/1/approve` using `APPROVER_TOKEN` with `{"comment":"Four-eyes verification sign-off"}` and save the response to `${PROOF_DIR}/api-policy-approved.json`. Observable result: `.policy_version.state` is `approved`, `.approval.approver_username` is `approver`, and `GET /api/audit/verify` remains `chain_valid: true` and `pqc_signatures_valid: true`.
- **Verify seeded four-eyes UI flow (mock mode):** On a `--mode mock` instance, sign in as `morgan.approver` / `demo-password`, click `page.getByRole('link', { name: /approvals/i })`, wait until `Loading Approvals (Four-Eyes)…`, `Loading approval queue…`, or `Loading screen…` is gone, assert `page.getByRole('article', { name: /approval review for Claims Sandbox Subset version 2/i }).getByRole('button', { name: /approve policy v2/i })` is disabled (self-authored), then fill `/review comment/i` on `Lower-Env Clinical De-ID version 3`, click `Approve Policy v3` and `Confirm Approve v3`, wait for the success banner `Approved Lower-Env Clinical De-ID v3`, and assert the article `Approved` badge is visible. The card can still read **In Review** for a moment after the banner appears.

## Gotchas

- **Bootstrap separation of duties is strict:** `unbak-server` intentionally provisions `admin` without `policies:approve` and `approver` without `policies:author`. Both `--bootstrap-admin-*` and `--bootstrap-approver-*` (configured automatically by `launch.sh`) are required to drive four-eyes approval end-to-end. A live `four_eyes_violation` needs an author who also holds `policies:approve`.
- **Version path is numeric:** `POST .../versions/{uuid}/submit` returns HTTP `422` `invalid path parameter format`. Use the version number from the create-version response.
- **Approved versions are immutable:** Once approved, a policy version cannot be edited; further changes create a new draft version, and approving a newer version automatically retires the previously approved version.
- **Policy-pipeline binding check:** Pipelines bound to a policy must match its `connection_id`, `sink_id`, and `target_mode`, and cannot start runs against a retired version.
