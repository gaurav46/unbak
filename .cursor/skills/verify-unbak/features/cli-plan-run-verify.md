# Offline CLI: Plan, Run, Verify & OpenAPI

Operators and host orchestrators run the offline `unbak` binary (`crates/unbak-cli`) with `--json` (`schema_version = "1"`) to inspect synthetic catalogs, compute deterministic partition read plans, execute bounded-memory multi-worker simulations, validate policy files and exported audit chains, generate DuckDB Iceberg views, and emit the OpenAPI 3.1.0 contract.

## Sub-features

- `cli-plan-demo`: Compute a deterministic 4-partition read plan with `--json` and verify `schema_version == "1"`.
- `cli-run-demo`: Execute a 2-worker, 4-partition synthetic simulation under a bounded `ByteBudget` and verify committed row/partition counts.
- `cli-verify-audit`: Validate an exported `unbak-server` audit log JSON file (`GET /api/audit`) offline via `unbak --json verify --audit-file`.
- `cli-verify-policy`: Validate a `PolicyDefinition` JSON file against `lower-env` deny-by-default rules via `unbak --json verify --policy-file`.
- `cli-openapi`: Export OpenAPI 3.1.0 JSON via `unbak openapi --output` and confirm it parses cleanly.

## How to get to it (user POV)

- **CLI binary:** `./target/debug/unbak --help` (or `cargo run --locked -p unbak-cli -- --help`).
- **Subcommands:** `catalog --demo`, `plan --demo`, `run --demo`, `verify`, `openapi`, `lake views`.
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
- **Verify a live server audit log offline:** Export `GET ${SERVER_URL}/api/audit` to `${SCRATCH_DIR}/audit.json` (authenticated with `ADMIN_TOKEN`), then run:
  ```bash
  ./target/debug/unbak --json verify --audit-file "${SCRATCH_DIR}/audit.json" \
    | tee "${PROOF_DIR}/cli-verify-audit.json" \
    | jq -e '.schema_version == "1" and .command == "verify" and .data.verified == true and .data.checks.audit_chain.valid == true'
  ```
  Observable result: exits `0` and confirms the SHA-256 hash chain of the server's audit log is intact.
- **Verify OpenAPI 3.1.0 export:** Run:
  ```bash
  ./target/debug/unbak --json openapi --output "${PROOF_DIR}/cli-openapi.json" \
    | jq -e '.schema_version == "1" and .command == "openapi" and (.data.openapi | startswith("3.1"))'
  jq -e '.openapi | startswith("3.1")' "${PROOF_DIR}/cli-openapi.json"
  ```
  Observable result: writes a valid OpenAPI 3.1.0 JSON document to `${PROOF_DIR}/cli-openapi.json`.

## Gotchas

- **`--demo` is mandatory for `catalog`, `plan`, and `run`:** Omitting `--demo` fails closed by design so users never mistake local synthetic simulations for real `.bak` or Postgres I/O. Local utility commands (`verify`, `openapi`, `lake views`) do not take `--demo`.
- **`--source` takes a connector kind, not a file path:** Pass `mssql-bak` or `postgres`; passing a `.bak` file path is rejected.
- **`unbak verify --audit-file` accepts either a raw `AuditEntry[]` array or the `AuditListResponse` object returned directly by `GET /api/audit`.**
