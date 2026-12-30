# Offline and remote CLI: Plan, Run, Verify, OpenAPI & System

Operators and host orchestrators run the `unbak` binary (`crates/unbak-cli`) with `--json` (`schema_version = "1"`) to inspect synthetic catalogs, compute deterministic partition read plans, execute bounded-memory multi-worker simulations, validate policy files and exported audit chains, generate DuckDB Iceberg views, emit the OpenAPI 3.1.0 contract, and call a live `unbak-server` through remote subcommands.

## Sub-features

- `cli-catalog-demo`: Inspect the synthetic demo catalog with `--json catalog --demo` and verify `dbo.patients`.
- `cli-plan-demo`: Compute a deterministic 4-partition read plan with `--json` and verify `schema_version == "1"`.
- `cli-run-demo`: Execute a 2-worker, 4-partition synthetic simulation under a bounded `ByteBudget` and verify committed row/partition counts.
- `cli-verify-audit`: Validate an exported `unbak-server` audit log JSON file (`GET /api/audit`) offline via `unbak --json verify --audit-file`.
- `cli-verify-policy`: Validate a `PolicyDefinition` JSON file against `lower-env` deny-by-default rules via `unbak --json verify --policy-file`.
- `cli-lake-views`: Generate DuckDB Iceberg view SQL via `unbak --json lake views`.
- `cli-openapi`: Export OpenAPI 3.1.0 JSON via `unbak openapi --output` and confirm it parses cleanly.
- `cli-system-status`: Call a live server with `unbak --json system status` and confirm storage mode and worker fleet fields.

## How to get to it (user POV)

- **CLI binary:** `./target/debug/unbak --help` (or `cargo run --locked -p unbak-cli -- --help`).
- **Local subcommands:** `catalog --demo`, `plan --demo`, `run --demo`, `verify`, `openapi`, `lake views`.
- **Remote subcommands:** `auth`, `connections`, `sinks`, `policies`, `pipelines`, `runs`, `keys`, `system`. Point them at the server with `--server` or `UNBAK_SERVER_URL`, and authenticate with `unbak auth login` or `UNBAK_TOKEN`.
- **Machine-readable contract:** Pass global flag `--json` before or after the subcommand.

## Driving it with the `unbak` CLI

Preconditions: Binary built at `./target/debug/unbak` (automatically built by `launch.sh --mode live`, or run `cargo build --locked -p unbak-cli`), and `$PROOF_DIR` exists (from `source "$STATE_FILE"` or a dedicated `/tmp/unbak-proof-<id>` directory).

- **Compute a deterministic dry-run read plan:** Run:
  ```bash
  ./target/debug/unbak --json plan --demo --source mssql-bak \
    --table dbo.patients --columns patient_id,status --partitions 4 \
    | tee "${PROOF_DIR}/cli-plan.json" \
    | jq -e '.schema_version == "1" and .command == "plan" and .data.partition_count == 4 and (.data.partition_ids | length) == 4'
  ```
  Observable result: exits `0`, prints JSON with `schema_version: "1"`, `command: "plan"`, `read_mode: "selective"`, and 4 deterministic `partition_ids`.
- **Execute a bounded multi-worker simulation:** Run:
  ```bash
  ./target/debug/unbak --json run --demo --source mssql-bak \
    --table dbo.patients --columns patient_id,status --workers 2 --partitions 4 \
    | tee "${PROOF_DIR}/cli-run.json" \
    | jq -e '.schema_version == "1" and .command == "run" and .data.status == "committed" and .data.partitions_committed == 4'
  ```
  Observable result: exits `0`, commits all 4 partitions across 2 workers under the default `ByteBudget`, and outputs deterministic `rows_written` and `bytes_written`.
- **Inspect the synthetic demo catalog:** Run:
  ```bash
  ./target/debug/unbak --json catalog --demo --source mssql-bak \
    | tee "${PROOF_DIR}/cli-catalog.json" \
    | jq -e '.schema_version == "1" and .command == "catalog" and .data.synthetic == true and .data.tables[0].name == "patients"'
  ```
  Observable result: exits `0` and lists synthetic `dbo.patients`.
- **Verify a live server audit log offline:** Export a complete page of `GET ${SERVER_URL}/api/audit?limit=500` to `${SCRATCH_DIR}/audit.json` (authenticated with `ADMIN_TOKEN`) and confirm `has_more` is false, then run:
  ```bash
  curl -fsS -H "Authorization: Bearer ${ADMIN_TOKEN}" "${SERVER_URL}/api/audit?limit=500" > "${SCRATCH_DIR}/audit.json"
  jq -e '.has_more == false and (.entries | type) == "array"' "${SCRATCH_DIR}/audit.json"
  ./target/debug/unbak --json verify --audit-file "${SCRATCH_DIR}/audit.json" \
    | tee "${PROOF_DIR}/cli-verify-audit.json" \
    | jq -e '.schema_version == "1" and .command == "verify" and .data.verified == true and .data.checks.audit_chain.valid == true'
  ```
  Observable result: exits `0` and confirms the SHA-256 hash chain of the server's audit log is intact. `GET /api/audit/export?format=json` returns a raw `AuditEntry[]` that `--audit-file` also accepts.
- **Verify a lower-env policy file:** Write a synthetic `PolicyDefinition` and run:
  ```bash
  cat > "${PROOF_DIR}/policy-valid.json" <<'EOF'
  {"tables":[{"schema_name":"dbo","table_name":"patients","columns":[{"column":"ssn","classification":"phi.direct","action":"tokenize"},{"column":"status","classification":"public","action":"keep"}]}]}
  EOF
  ./target/debug/unbak --json verify --policy-file "${PROOF_DIR}/policy-valid.json" --environment lower-env \
    | tee "${PROOF_DIR}/cli-verify-policy.json" \
    | jq -e '.schema_version == "1" and .command == "verify" and .data.verified == true and .data.checks.policy.valid == true and .data.checks.policy.environment == "lower-env"'
  ```
  Observable result: exits `0` and reports the policy valid for `lower-env`.
- **Generate DuckDB Iceberg views:** Run:
  ```bash
  ./target/debug/unbak --json lake views --tables dbo.patients \
    | tee "${PROOF_DIR}/cli-lake-views.json" \
    | jq -e '.schema_version == "1" and .command == "lake.views" and (.data.views | length) == 1'
  ```
  Observable result: exits `0` and emits DuckDB SQL over `iceberg_scan`.
- **Verify OpenAPI 3.1.0 export:** Run:
  ```bash
  ./target/debug/unbak --json openapi --output "${PROOF_DIR}/cli-openapi.json" \
    | jq -e '.schema_version == "1" and .command == "openapi" and (.data.openapi | startswith("3.1"))'
  jq -e '.openapi | startswith("3.1")' "${PROOF_DIR}/cli-openapi.json"
  ```
  Observable result: writes a valid OpenAPI 3.1.0 JSON document to `${PROOF_DIR}/cli-openapi.json`.
- **Inspect live system status through the remote CLI:** Authenticate, then run:
  ```bash
  ADMIN_TOKEN="$(jq -n --arg p "$(cat "$ADMIN_PW_FILE")" '{username:"admin",password:$p}' \
    | curl -fsS -H 'content-type: application/json' -d @- "${SERVER_URL}/api/auth/login" | jq -r '.access_token')"
  UNBAK_SERVER_URL="${SERVER_URL}" UNBAK_TOKEN="${ADMIN_TOKEN}" \
    ./target/debug/unbak --json system status \
    | tee "${PROOF_DIR}/cli-system-status.json" \
    | jq -e '.schema_version == "1" and .command == "system.status" and .data.storage_mode == "in_memory"'
  ```
  Observable result: exits `0` and reports the disposable live server's in-memory storage mode. Do not write `UNBAK_TOKEN` or the login token into `${PROOF_DIR}`.

## Gotchas

- **`--demo` is mandatory for `catalog`, `plan`, and `run`:** Omitting `--demo` fails closed by design so users never mistake local synthetic simulations for real `.bak` or Postgres I/O. Local utility commands (`verify`, `openapi`, `lake views`) and remote commands (`auth`, `connections`, `sinks`, `policies`, `pipelines`, `runs`, `keys`, `system`) do not take `--demo`.
- **Remote CLI needs a live server and token:** `system status` fails closed without `UNBAK_SERVER_URL` / `--server` and a bearer token. Prefer `UNBAK_TOKEN` from a disposable login over pasting secrets on the command line.
- **`--source` takes a connector kind, not a file path:** Pass `mssql-bak` or `postgres`; passing a `.bak` file path is rejected.
- **`unbak verify --audit-file` accepts either a raw `AuditEntry[]` array or the `AuditListResponse` object returned directly by `GET /api/audit`.** Default `GET /api/audit` pages at 100 entries from the genesis of the chain. A first page still verifies, but `has_more: true` means the export is incomplete. Prefer `?limit=500` and assert `has_more == false`. `order=desc` or a filtered non-contiguous page fails chain verification. CLI audit verify checks the SHA-256 chain, not `ML-DSA-65` signatures.
