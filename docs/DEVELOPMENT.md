# Developer guide: check out, set up and run unbak

This page gets you from a fresh machine to a working build, a running server, the UI, and a green
local check. For *how to write* code read [CODING_GUIDELINES.md](CODING_GUIDELINES.md), and for *how to
propose* a change read [CONTRIBUTING.md](../CONTRIBUTING.md).

> **Data safety first.** Everything below uses synthetic data only. Never point a local stack, a
> test or a benchmark at a real backup, a real database or a production key. See ADR
> [0009](adr/0009-open-source.md) and the [non-negotiables in CLAUDE.md](../CLAUDE.md).

## 1. Prerequisites

| Tool | Version | Needed for |
|---|---|---|
| Git | 2.42 or newer (any version with SHA-256 repository support) | Cloning. This repository uses **SHA-256 object IDs** |
| [rustup](https://rustup.rs) | any | Installs the pinned Rust toolchain from `rust-toolchain.toml` (Rust `1.100.1`, edition 2024, with `rustfmt` and `clippy`) |
| `cargo-deny` | 0.22.x | Licence and advisory checks (`cargo deny check`) |
| Node.js | 26 (with npm; CI and the compose `ui` service use 26, and 22 LTS also works) | `ui/` (`npm run format:check`, `lint`, `check:unused`, `typecheck`, `test`, `build`, `test:e2e`) |
| Playwright Chromium | installed via `cd ui && npx playwright install --with-deps chromium` | Running the CI-enforced Playwright E2E suite (`npm run test:e2e`) locally |
| Docker | recent, with Compose v2 | Local Postgres/ClickHouse/object store, the backup factory and `smoke_*` integration tests |
| Python | 3.10 or newer for local scripts (`3.14` pinned in CI for `python-sdk` with hash-pinned `python/requirements-ci.txt`; standard library for factory/deck; PyYAML / `python3-yaml` for Helm & workflow checks; `pytest`, `pytest-asyncio`, and `ruff` for `python/`) | The backup factory (`testdata/factory/generate.py`), deck build, `deploy/helm/verify_render.py`, `.github/scripts/`, and `python/` SDK & orchestrator checks (`pytest -v`, `ruff check .`) |
| Go | 1.26.12 (declared in `terraform-provider-unbak/go.mod`) | `terraform-provider-unbak/` (`go vet ./...`, `go test -v -count=1 ./...`, and `TestAcc` acceptance tests) |
| Helm | 3.x (`v3.17.2` in CI) | Chart lint and render contract checks (`python3 deploy/helm/verify_render.py`) |
| `lychee` | 0.24.x (installed by `.agents/install.sh`) | Required for offline Markdown link checks (`lychee --offline --no-progress`, enforced by `.githooks/pre-commit` on staged `.md` files and by CI) |
| `curl`, `jq`, `openssl` | any | The local run examples below (health checks, login, generating dev secrets) |
| Rust nightly + `cargo-fuzz` | optional | Running fuzz targets locally |

On Linux and in cloud agent sessions, [`.agents/install.sh`](../.agents/install.sh) installs
`cargo-deny` and `lychee` (checksum-verified), fetches Cargo dependencies, runs `npm ci` in `ui/`,
and configures `git config core.hooksPath .githooks`. It is idempotent, so it is safe to re-run:

```bash
bash .agents/install.sh
```

Elsewhere, install the tools by hand:

```bash
cargo install --locked cargo-deny
```

```bash
rustup toolchain install nightly-2026-12-24 && cargo install cargo-fuzz   # optional, for fuzzing (keep in sync with .github/actions/run-fuzz-target/action.yml)
```

## 2. Check out

```bash
git clone https://github.com/gaurav46/unbak.git
```

```bash
cd unbak
```

If you plan to contribute, fork first and clone your fork instead, then add this repository as
`upstream`. Branch from `main` (`feat/…`, `fix/…`, `docs/…`); see [CONTRIBUTING.md](../CONTRIBUTING.md).

The first `cargo` command inside the checkout downloads the pinned toolchain automatically. Confirm it:

```bash
rustc --version   # rustc 1.100.1
```

## 3. Repository tour

| Path | What it is |
|---|---|
| `crates/unbak-core`, `crates/unbak-types` | Trait contracts (`Source`, `Sink`, `Transform`, `TypeMapper`, `KeyProvider`), `ByteBudget`, `Sensitive<T>`, logical types |
| `crates/unbak-keys` | KEK loading (`UNBAK_KEK_FILE`), v1 `AES-256-GCM` envelope encryption, and NIST FIPS 203/204 (`ML-KEM-768`, `ML-DSA-65`) primitives |
| `crates/unbak-policy`, `crates/unbak-deid`, `crates/unbak-classify` | Policy compiler, de-identification transforms, classification |
| `crates/source-mssql-bak`, `crates/source-postgres` | Source connectors (`.bak` decoder, Postgres COPY binary) |
| `crates/sink-clickhouse`, `crates/sink-iceberg` | Sink connectors |
| `crates/unbak-server` | Axum control-plane API (`unbak-server` binary), granular RBAC, user/role management & PQC auth/audit |
| `crates/unbak-worker` | Partition worker (`unbak-worker` binary) |
| `crates/unbak-cli` | The `unbak` CLI |
| `crates/unbak-testkit` | Factory cache, oracle diffing, canary scanner |
| `ui/` | React + TypeScript + Vite console ([ui/README.md](../ui/README.md)) |
| `migrations/` | Reversible Postgres schema (`0001_initial_schema` core governance, `0002_rbac_permissions_pqc` granular RBAC & PQC keys/audit, `0003_pipeline_policy_bindings` policy-pipeline bindings, `0004_lineage_edges_unique_index` lineage uniqueness, `0005_discovery_jobs` async snapshot discovery queue, `0006_audit_log_filter_indexes` B-tree filter indexes on `audit_log`, `0007_runs_list_indexes` runs list indexes, `0008_pipeline_delete_run_history` nullable `runs.pipeline_id` for preserved history, `0009_pipeline_schedule_state` UTC cron schedule state, `0010_schema_changes` schema drift change records, `0011_custom_rule_packs` custom classification rule packs, `0012_policy_archive` soft-archive metadata on `policies`, `0013_pipeline_failure_thresholds` failure streak tracking and auto-pause thresholds, `0014_pipeline_schedule_timezone` optional IANA schedule timezone, `0015_run_logs` bounded per-run structured logs, `0016_transform_presets` workspace custom transform presets, `0017_discovery_jobs_cancelled_status` `cancelled` terminal status on `discovery_jobs`, `0018_api_token_scopes_and_last_used` permission-subset `scopes` and `last_used_at` on `api_tokens`, `0019_run_partition_timing` nullable `started_at` and `finished_at` timestamps on `run_partitions`, `0020_pipeline_post_job_scripts` post-commit SQL scripts, `post_job` run status, `data_committed`, and `run_post_job_executions`, `0021_partition_retry_backoff` per-pipeline retry policy and `run_partitions.next_attempt_at`, `0022_pipeline_pre_run_freshness` pre-run schema freshness gate settings, deferred discovery tracking, and `discovery_jobs.trigger_source`, `0023_pipeline_destination_naming` per-pipeline destination namespace mode, format, table prefix, and run destination target snapshots, `0024_pipeline_tags` workspace-managed color-coded pipeline tags and pipeline-tag associations, `0025_run_stage_timeline` stage timeline timestamps, topological wave order, and bounded per-attempt history on `runs` and `run_partitions`, `0026_pipeline_execution_limits` per-pipeline concurrency cap, run/partition timeouts, `runs.failure_reason`, and `run_partitions.leased_at`, `0027_table_watermarks` per-pipeline committed table watermarks for incremental table sync mode, `0028_audit_log_status_and_error` `status` (`succeeded`/`failed`), sanitized `error_message`, and `(status, seq)` filter index on `audit_log`, `0029_pipeline_memory_limit` optional per-pipeline `memory_limit_bytes` override on `pipelines`, `0030_diagnostic_run_logs` per-run diagnostic metadata and envelope-encrypted `run_diagnostic_logs` table with 24-hour TTL, `0031_pipeline_destination_metadata_columns` opt-in `include_destination_metadata_columns` toggle on `pipelines` and run snapshot on `runs`, `0032_external_secret_stores` `storage_backend`, `external_ref`, and nullable envelope columns on `secrets` for external secret managers, `0033_worker_zones` optional `worker_zone` routing columns on `connections`, `sinks`, `pipelines`, `runs`, `discovery_jobs`, and `probe_jobs`, `0034_policy_inheritance` parent-child policy inheritance and override patches, `0035_pipeline_dead_letter_policy` opt-in `dead_letter_policy` on `pipelines`/`runs` and value-free rejection counts, reasons, and dead-letter artifact references on `runs`/`run_partitions`/`compliance_reports`, `0036_oauth_applications` `oauth_applications` table and `api_tokens.oauth_application_id` for workspace OAuth2 machine principals, `0037_user_groups` `user_groups`, `user_group_roles`, and `user_group_members` for native user groups with role inheritance and OIDC claim sync, `0038_scim_provisioning` `scim_tokens`, `scim_groups`, `scim_group_members`, and user SCIM provisioning columns for SCIM 2.0 users and groups provisioning, `0039_pipeline_backfill_new_columns` opt-in `backfill_new_columns` toggle on `pipelines` for automatic watermark reset, `0040_workspaces` first-class workspaces, memberships, group bindings, and `workspace_id` scoping across resources) |
| `deploy/` | Docker Compose dev stack and Helm chart ([deploy/README.md](../deploy/README.md)) |
| `testdata/factory/` | Synthetic SQL Server backup factory and committed oracles ([testdata/README.md](../testdata/README.md)) |
| `fuzz/` | `cargo-fuzz` targets (a separate workspace) |
| `docs/` | Plan, ADRs, format notes, CI notes, deck |

Each crate has a `README.md` with its purpose, invariants and owning agent role.

## 4. Build

```bash
cargo build --workspace --locked
```

Build only the three binaries (faster):

```bash
cargo build --locked -p unbak-cli -p unbak-server -p unbak-worker
```

The binaries land in `target/debug/`: `unbak`, `unbak-server` and `unbak-worker`. Add `--release`
for benchmarks or realistic throughput.

## 5. Run

### 5.1 The CLI (Local Demo and Remote Workflows)

The CLI (`unbak-cli`, installed as the `unbak` binary) supports both **offline local commands**
(synthetic `--demo` simulations and local utilities) and **live remote control-plane commands**
against a running `unbak-server`. Every command accepts `--json` for the stable machine-readable
envelope (`schema_version = "1"`).

**Local offline commands:** `catalog`, `plan`, and `run` execute local synthetic simulations (no
real source files are read and no sink files are written) and require `--demo` with a supported
connector kind (`mssql-bak` or `postgres`). Local utility commands (`verify`, `openapi`, and
`lake views`) perform real local operations without `--demo`.

```bash
cargo run -p unbak-cli -- --help
```

```bash
cargo run -p unbak-cli -- plan --demo --table dbo.patients --columns patient_id,status --partitions 4
```

```bash
cargo run -p unbak-cli -- --json run --demo --workers 2 --partitions 4
```

```bash
cargo run -p unbak-cli -- openapi --output /tmp/openapi.json
```

Other local subcommands: `catalog --demo`, `verify --policy-file <file>` /
`verify --audit-file <file>`, and `lake views`. Run any of them with `--help` for its options.

**Live remote control-plane commands:** `unbak` talks directly to `unbak-server` across 10 remote
subcommands — `auth` (`login`, `status`, `logout`, `token create`, `token list`, `token revoke`),
`workspaces` (`list`, `use`), `connections`, `sinks`, `policies`, `pipelines`, `runs`, `keys`,
`system`, and `mcp`. Remote commands never print raw passwords, `unbak_pqt_` tokens, or secret
material to stdout or stderr.

- **Global remote flags**: `--server <URL>` (override server base URL), `--profile <NAME>` (select
  a named CLI profile), `--workspace <SLUG_OR_UUID>` (target workspace sent via `X-Unbak-Workspace`,
  overriding `UNBAK_WORKSPACE` and the active profile workspace), `--config <PATH>` (profile config
  path; defaults to `~/.config/unbak/config.json`), and `--allow-insecure-http` (permit plain
  `http://` to non-loopback hosts for isolated dev/test environments).
- **Environment variables**: `UNBAK_SERVER_URL`, `UNBAK_TOKEN`, `UNBAK_PROFILE`, `UNBAK_WORKSPACE`,
  `UNBAK_CONFIG`, and `UNBAK_ALLOW_INSECURE_HTTP`.

Authenticate against a local server started in [5.2](#52-the-control-plane-server), inspect or
select a workspace, and mint a personal API token (optionally pinned to a single workspace via
`--workspace`) written to a `0600` file (never printed to stdout):

```bash
cargo run -p unbak-cli -- auth login \
  --server http://127.0.0.1:8080 \
  --username admin \
  --password-file .dev-secrets/admin-password
```

```bash
cargo run -p unbak-cli -- workspaces list
cargo run -p unbak-cli -- workspaces use default
```

```bash
cargo run -p unbak-cli -- --json auth token create \
  --name local-dev \
  --workspace default \
  --output-file .dev-secrets/admin.pat
```

```bash
UNBAK_SERVER_URL=http://127.0.0.1:8080 UNBAK_TOKEN="$(tr -d '\r\n' < .dev-secrets/admin.pat)" \
  UNBAK_WORKSPACE=default \
  cargo run -p unbak-cli -- --json system status
```

To launch the MCP stdio server pinned to a specific workspace for the lifetime of the session:

```bash
UNBAK_SERVER_URL=http://127.0.0.1:8080 UNBAK_TOKEN="$(tr -d '\r\n' < .dev-secrets/admin.pat)" \
  cargo run -p unbak-cli -- mcp --workspace default --read-only
```

### 5.2 The control-plane server

The server currently keeps its state **in memory** (`InMemoryStore`); the Postgres-backed store is
still to come, so data is lost on restart and no database is needed to run it.

Create a dev-only shared KEK keyring (mode `0400`) and throwaway bootstrap admin, approver, and worker service account passwords (mode `0600`; rerunning preserves existing files, and never pass passwords on the command line):

```bash
mkdir -p .dev-secrets
if [ ! -f .dev-secrets/kek.json ]; then
  DEV_KEK_B64="$(openssl rand -base64 32)"
  cat > .dev-secrets/kek.json <<EOF
{
  "active_kek_id": "dev-kek-01",
  "keys": {
    "dev-kek-01": "${DEV_KEK_B64}"
  }
}
EOF
fi
chmod 0400 .dev-secrets/kek.json
if [ ! -f .dev-secrets/admin-password ]; then
  openssl rand -base64 18 > .dev-secrets/admin-password
fi
chmod 0600 .dev-secrets/admin-password
if [ ! -f .dev-secrets/approver-password ]; then
  openssl rand -base64 18 > .dev-secrets/approver-password
fi
chmod 0600 .dev-secrets/approver-password
if [ ! -f .dev-secrets/worker-password ]; then
  openssl rand -base64 18 > .dev-secrets/worker-password
fi
chmod 0600 .dev-secrets/worker-password
```

`.dev-secrets/` is git-ignored. Start the server with `UNBAK_KEK_FILE=.dev-secrets/kek.json` (shared with `unbak-worker` for secret-backed probes), provisioning `Bootstrap Administrator`, `Bootstrap Approver` (for four-eyes policy approval), and the dedicated `worker` service account:

```bash
UNBAK_KEK_FILE=.dev-secrets/kek.json RUST_LOG=unbak_server=info cargo run -p unbak-server -- --bind 127.0.0.1:8080 --bootstrap-admin-user admin --bootstrap-admin-password-file .dev-secrets/admin-password --bootstrap-approver-user approver --bootstrap-approver-password-file .dev-secrets/approver-password --bootstrap-worker-user worker --bootstrap-worker-password-file .dev-secrets/worker-password --cors-origin http://localhost:5173 --cors-origin http://127.0.0.1:5173
```

Check it from another terminal:

```bash
curl -fsS http://127.0.0.1:8080/healthz
```

```bash
curl -fsS http://127.0.0.1:8080/api/crypto/pqc-keys | jq '{kem: .credential_kem.key_id, audit: .audit_signing.key_id, token: .token_signing.key_id}'
```

```bash
curl -fsS http://127.0.0.1:8080/api/openapi.json | head -c 300
```

Log in to get an `ML-DSA-65`-signed bearer token (`unbak_pqt_...`; the UI encapsulates passwords
client-side with `ML-KEM-768`, while local CLI scripts can send JSON over TLS, reading the password
from the file so it never appears in shell history):

```bash
jq -n --arg p "$(cat .dev-secrets/admin-password)" '{username:"admin",password:$p}' | curl -fsS -H 'content-type: application/json' -d @- http://127.0.0.1:8080/api/auth/login
```

Server flags (23): `--bind` (default `127.0.0.1:8080`), `--metrics-bind` (optional socket address
for the dedicated Prometheus `/metrics` scrape listener, e.g. `127.0.0.1:9464`; falls back to
`UNBAK_METRICS_BIND` when omitted and disabled by default), `--cors-origin` (repeatable),
`--public-url` (optional public console origin such as `https://console.example.com` used to build
absolute links in invitation and password-reset emails; falls back to `UNBAK_PUBLIC_URL` when
omitted, treats blank env values as unset, and fails closed on malformed origins),
`--bootstrap-admin-user` + `--bootstrap-admin-password-file` (paired; provisions an `admin` +
`operator` + `data_steward` account), `--bootstrap-approver-user` +
`--bootstrap-approver-password-file` (paired; provisions an initial `approver` account with
`policies:approve` and `samples:unmask` under strict separation of duties),
`--bootstrap-worker-user` + `--bootstrap-worker-password-file` (paired; provisions a worker service
account with the built-in `operator` role: `catalog:read`, `connections:manage`, `pipelines:manage`,
`pipelines:dry_run`, `runs:execute`, `runs:diagnostic_logs`, and `notifications:manage`, plus
platform-only `worker:execute` via `mark_service_account`), `--allowed-backup-dir` (explicit
allowed directory prefix for absolute local `mssql-bak` connection paths),
`--probe-allow-private-networks` (allows control-plane pre-flight hostname checks and outbound
notification webhooks to target RFC 1918, CGNAT, and IPv6 ULA private networks while keeping
loopback, link-local, and cloud metadata addresses blocked; live data-plane probes are governed
independently by `unbak-worker --allow-private-probe-networks`), `--probe-allow-loopback`
(dev-only: allows control-plane pre-flight checks and outbound notification webhooks to target
`127.0.0.0/8`, `::1`, and `localhost` when running natively against local services; pair with
`unbak-worker --allow-loopback-probes` and never enable in production), `--smtp-host` +
`--smtp-from` (paired; optional workspace SMTP relay hostname and verified `From:` address
powering both outbound `email` notification channels and transactional user invitation and password
reset emails — when unconfigured, `POST /api/auth/password-reset/request` returns `accepted: false`
while user invitations fall back to manual link delivery), `--smtp-port` (default `587` for
STARTTLS; use `465` for implicit TLS), `--smtp-tls-mode` (`starttls` default or `tls`),
`--smtp-username` (optional SMTP auth username; requires `--smtp-host`), `--smtp-password-file`
(optional path to SMTP relay password file, encrypted at rest in `unbak-keys` under purpose
`smtp_credential`; requires `--smtp-host`), `--seed-sample-dataset` (default `false`; seeds the
built-in synthetic
healthcare sample dataset — source connection, target sink, discovered snapshot, 4 catalog tables,
and 5 masked classification suggestions — at startup), `--signup-enabled` (default `false`; enables
opt-in self-service account registration on the sign-in screen, requiring at least one
`--signup-allowed-domain` or `UNBAK_SIGNUP_ALLOWED_EMAIL_DOMAINS`; falls back to
`UNBAK_SIGNUP_ENABLED` when omitted), `--signup-allowed-domain` (repeatable; allowed corporate email
domain for self-service signup; falls back to comma-separated `UNBAK_SIGNUP_ALLOWED_EMAIL_DOMAINS`
when omitted), and `--signup-default-role` (default `viewer`; non-high-risk RBAC role slug assigned
to self-registered users; falls back to `UNBAK_SIGNUP_DEFAULT_ROLE` when omitted). Passing only one
flag from any bootstrap pair or the `--smtp-host` / `--smtp-from` pair (or passing `--smtp-username`
or `--smtp-password-file` without `--smtp-host`) returns a CLI argument error.
Omitting all bootstrap flags starts `InMemoryStore` with zero users and logs a startup warning.
`unbak-server` loads `UNBAK_KEK_FILE` via `InMemoryStore::try_from_env()` /
`FileKekProvider::from_env()`, falling back to `EphemeralKekProvider` only when `UNBAK_KEK_FILE` is
unset and failing closed at startup if configured and unreadable or invalid (permissions/format).
`unbak-server` also reads `UNBAK_OIDC_*` (plus legacy `UNBAK_COOKIE_SECURE` and
`UNBAK_SESSION_TTL_HOURS` fallbacks) for OIDC SSO configuration, and both `unbak-server` and
`unbak-worker` load optional external secret store backends via
`ExternalSecretStoreRegistry::from_env()` from `UNBAK_AWS_SECRETS_*`, `UNBAK_GCP_SECRETS_*`,
`UNBAK_AZURE_KEYVAULT_*`, and `UNBAK_VAULT_*`. External secret stores are opt-in: ambient
`VAULT_ADDR` and `AWS_REGION` are ignored unless explicitly enabled via `UNBAK_VAULT_ADDR` /
`UNBAK_VAULT_ENABLED=true` or `UNBAK_AWS_SECRETS_REGION` / `UNBAK_AWS_SECRETS_ENABLED=true`.
Logging defaults to `unbak_server=info,warn` and can be overridden via `RUST_LOG`.

### 5.3 A worker

Workers lease work from the server with a bearer token of an account holding the platform-only
`worker:execute` permission (a bootstrapped worker service account via
`unbak-server --bootstrap-worker-user` or an instance-level platform administrator). Accounts
without `worker:execute` (including workspace `Operator`, `Admin`, `Viewer`, `Data Steward`, and
`Approver` roles, custom roles, OAuth2 applications, and workspace-pinned personal API tokens) can
still use tokens for permitted control-plane REST API requests, but all `/api/worker/*` routes
return HTTP 403.

Prefer running `unbak-worker` in credential mode (`--username` + `--password-file`) with the
bootstrapped `worker` service account created in §5.2 — the worker exchanges credentials via
`POST /api/auth/login` and re-authenticates automatically on HTTP 401. Pass `--server-url`
explicitly whenever the control-plane server is not running on the default
`http://127.0.0.1:8080`:

```bash
mkdir -p .dev-backups
RUST_LOG=unbak_worker=info,warn cargo run -p unbak-worker -- --server-url http://127.0.0.1:8080 --worker-id worker-local-1 --username worker --password-file .dev-secrets/worker-password --memory-limit-bytes 268435456 --allowed-backup-dir "$(pwd)/.dev-backups" --kek-file .dev-secrets/kek.json
```

Alternatively, to run in static-token mode (`--token-file`, mutually exclusive with `--username` and
`--password-file`), mint an instance-scoped personal API token from **Account Settings** (`/account`)
for an account holding `worker:execute` (workspace-pinned tokens exclude `worker:execute`), or fetch
a short-lived session token via `POST /api/auth/login` (log in again when it expires) and pass
`--token-file .dev-secrets/worker-token` in place of `--username` and `--password-file`:

```bash
jq -n --arg p "$(cat .dev-secrets/worker-password)" '{username:"worker",password:$p}' | curl -fsS -H 'content-type: application/json' -d @- http://127.0.0.1:8080/api/auth/login | jq -r .access_token > .dev-secrets/worker-token && chmod 0600 .dev-secrets/worker-token
```

Pass the same `--allowed-backup-dir` path to `unbak-server` if you register absolute `file:///` backup URIs (relative paths such as `sample.bak` are always resolved inside the worker's `--allowed-backup-dir`). In the Docker Compose dev stack (`deploy/docker-compose.yml`), `.dev-backups/` (overridable via `UNBAK_BACKUPS_DIR`) is mounted read-only at `/var/lib/unbak/backups` into `unbak-worker` only, and both `unbak-server` and `unbak-worker` are started with `--allowed-backup-dir /var/lib/unbak/backups`.

It logs `starting lease loop` and polls until you press Ctrl-C (`SIGINT`) or send Unix `SIGTERM`.
Worker flags: `--server-url`, `--worker-id`, `--zone` (optional network/environment zone tag, e.g.
`us-east-vpc`; falls back to `UNBAK_WORKER_ZONE` when omitted; must be 1–63 lowercase ASCII
letters, digits, or hyphens starting and ending with an alphanumeric character; blank or omitted
values map to the unzoned default so the worker serves unzoned default jobs only, while invalid or
non-UTF-8 values fail closed at startup), authentication via either `--token-file` or paired
`--username` + `--password-file` (exchanges credentials via `POST /api/auth/login` and
re-authenticates automatically on HTTP 401; mutually exclusive with `--token-file`),
`--memory-limit-bytes` (the worker's `ByteBudget`; finding the tables in a multi-GB `.bak` needs about 100 MB, so the Docker Compose dev stack uses 256 MiB, which `UNBAK_WORKER_MEMORY_LIMIT_BYTES` in `deploy/.env` overrides), `--max-memory-limit-bytes` (optional hard ceiling for per-pipeline memory overrides; falls back to `UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES` when unset, treating blank values as unset and failing closed on non-UTF-8, unparseable, or out-of-range values outside `--memory-limit-bytes` through `MAX_BUDGET_CAPACITY`), `--poll-interval-ms` (default 500; how often an
idle worker polls), `--heartbeat-interval-ms` (optional partition lease heartbeat interval in
milliseconds; must be > 0 and at most half the lease TTL), `--stall-timeout-secs` (optional
data-plane progress stall timeout in seconds; cancels a lease when no rows/bytes advance within the
window), `--allowed-backup-dir` (allowed root
directory for local `mssql-bak` backup files; fails closed if omitted), `--kek-file` (KEK file path
for unwrapping KEK-protected credentials during worker-side probes; falls back to `UNBAK_KEK_FILE`
when unset), `--allow-private-probe-networks` (allows worker-side probes to reach RFC 1918, CGNAT,
and IPv6 ULA private networks while keeping loopback, link-local, and cloud metadata addresses
blocked), and `--allow-loopback-probes` (dev-only: allows worker-side probes to reach `127.0.0.0/8`,
`::1`, and `localhost` when running natively against local services; pair with
`unbak-server --probe-allow-loopback` and never enable in production), and `--metrics-bind`
(optional dedicated Prometheus `/metrics` listener; falls back to `UNBAK_METRICS_BIND` and disabled
by default). `unbak-worker` defaults logging to `unbak_worker=info,warn`
(overridable via `RUST_LOG`). Unless `--metrics-bind` / `UNBAK_METRICS_BIND` is set, workers do not
open an inbound port. The
standalone binary's partition handler is still a no-op (it acknowledges leased partitions without
writing data); the real decode → de-id → sink path is exercised by the end-to-end tests in
`crates/unbak-worker/tests/`.

### 5.4 The UI

```bash
cd ui && npm ci
```

By default the dev server uses **MSW mocks**, so no backend is needed:

```bash
npm run dev
```

Open <http://localhost:5173> (open a second tab signed in as another mock persona to watch live
cross-tab sync & notifications over `BroadcastChannel`). Browser sign-in and password management
require a secure context (HTTPS or `localhost`) because `ML-KEM-768` credential encryption relies
on the browser Web Crypto API (`crypto.subtle`); if Vite is running on a remote host, forward the
port with `ssh -L 5173:localhost:5173 <host>` and open <http://localhost:5173>, or terminate TLS in
front of the console. To use a running `unbak-server` instead,
turn the mocks off. Vite proxies `/api` (including WebSocket upgrades to `/api/events/ws`) and `/scim` to
`VITE_API_PROXY_TARGET` (default `http://localhost:8080`) while preserving the browser `Host` header
by default (`changeOrigin: false`) so `unbak-server`'s same-origin WebSocket check passes for
`http://localhost:5173`, `http://127.0.0.1:5173`, and custom local ports. Set
`VITE_API_PROXY_CHANGE_ORIGIN=true` only when proxying to a remote HTTPS target that requires `Host`
rewriting:

```bash
VITE_USE_MOCKS=false VITE_API_PROXY_TARGET=http://127.0.0.1:8080 npm run dev
```

When running the UI in Vite dev mode on loopback port `5173`, Account Settings defaults the
copyable worker `--server-url` to `http://127.0.0.1:8080` instead of the Vite proxy origin; set
`VITE_WORKER_SERVER_URL` to override that default.

If you change the server's API, regenerate both OpenAPI copies and the UI types (never edit
`ui/src/api/generated/schema.ts` by hand):

```bash
cargo run -p unbak-cli -- openapi --output docs/api/openapi.json && cp docs/api/openapi.json ui/src/api/openapi.json && (cd ui && npm run gen:api)
```

### 5.5 Local infrastructure (Docker Compose)

Postgres 19, ClickHouse 26.9 and an S3-compatible object store (RustFS), bound to `127.0.0.1` with **dev-only** credentials:

```bash
docker compose -f deploy/docker-compose.yml up -d
```

| Service | Address | Default user / password (override in a `.env`) |
|---|---|---|
| Postgres | `127.0.0.1:5432`, db `unbak` (mounted `migrations/*.up.sql` files applied on first start; recreate `postgres_data` with `down -v` after new migrations or a Postgres major upgrade, see [deploy/README.md](../deploy/README.md)) | `unbak_dev` / `dev_only_change_me` |
| ClickHouse | HTTP `127.0.0.1:8125` (override the host port with `UNBAK_CH_HTTP_PORT` in `deploy/.env`), native `127.0.0.1:9000` | `unbak_dev` / `dev_only_change_me` |
| Object store (RustFS, service `minio`) | S3 API `127.0.0.1:9002` (path-style), console `http://127.0.0.1:9001/rustfs/console/` | `unbak_dev_minio` / `dev_only_minio_change_me` |

> **Native Test Connection / Test Sink against `127.0.0.1`:** Because both binaries block loopback probes by default, if you run `unbak-server` and `unbak-worker` natively (§5.2–§5.3) and want to test the Compose services above on `127.0.0.1`, start `unbak-server --probe-allow-loopback` and `unbak-worker --allow-loopback-probes` (dev-only; both log a startup warning and still block link-local and cloud metadata addresses). When running the whole stack in containers (`--profile app`), use the Compose service hostnames (`postgres`, `clickhouse`, `minio`) instead.

Stop the stack, and add `-v` to also delete its volumes:

```bash
docker compose -f deploy/docker-compose.yml down
```

#### The whole stack in containers

Instead of running the server, worker and UI natively (§5.2 to §5.4), you can run them in Compose
as well. The `app` profile builds and runs the server and a sandboxed worker, and the `ui` profile
adds the Vite dev server with the mocks off, proxying `/api` to that server. `ui` needs `app`.

They need four **dev-only** files in `.dev-secrets/` — the KEK keyring `kek.json` (§5.6), the
bootstrap admin password `admin-password`, the bootstrap approver password `approver-password`, and
the dedicated worker service account password `worker-password` (password files as in §5.2–§5.3) —
plus the local `.dev-backups/` directory (git-ignored,
overridable via `UNBAK_BACKUPS_DIR`; mounted read-only into `unbak-worker` as in §5.3). Create them
as shown in [deploy/README.md §1](../deploy/README.md#1-local-development-stack-docker-compose) (at
minimum `mkdir -p .dev-backups` before first startup so Docker does not auto-create it as `root`),
then:

```bash
mkdir -p .dev-backups
docker compose -f deploy/docker-compose.yml --profile app --profile ui up
```

```bash
curl -fsS http://127.0.0.1:8080/healthz
```

The first start compiles the server and worker (a few minutes) in a one-shot `unbak-build`
container, into a Docker volume rather than your `target/`. The server bootstraps the `admin`,
`approver`, and `worker` users from `admin-password`, `approver-password`, and `worker-password`. A
one-shot `worker-secrets` container stages copies of the KEK and the dedicated worker service
account password (mode `0400`, owned by the worker's uid, and clearing any stale `token`
file from older volumes) so there is no token to create by hand. The worker runs the built binary
as a non-root user with a read-only filesystem, no capabilities, and `restart: unless-stopped`,
authenticating in credential mode (`--username` and `--password-file`). The UI is on
<http://localhost:5173> (for remote hosts, use HTTPS or forward the port with
`ssh -L 5173:localhost:5173 <host>` and open <http://localhost:5173>, since browsers disable
`crypto.subtle` on non-localhost HTTP).

The server keeps its state and sessions in memory, so restarting `unbak-server` (or letting the
12-hour session expire) invalidates existing sessions. Because Docker Compose runs `unbak-worker`
in credential mode (`--username` and `--password-file`) with `restart: unless-stopped`, the worker
automatically re-authenticates once via `POST /api/auth/login` on HTTP 401 and continues polling
when re-login succeeds (exiting non-zero immediately only if re-login fails with a 4xx status, if
HTTP 401 repeats after refresh, or on HTTP 403). If `unbak-server` stays unavailable longer than
the login retry budget, Docker restarts `unbak-worker` automatically until the server returns — no
manual 4-service `--force-recreate` recovery is needed. In static-token mode (`--token-file`, for
standalone or remote workers using personal API tokens), `unbak-worker` retries transient transport
errors, HTTP 429, and HTTP 5xx responses with bounded backoff capped at 5 seconds, and exits
immediately with a non-zero exit code (logging the HTTP status code) on unrecoverable HTTP 401 or
HTTP 403 (missing `worker:execute` permission). After changing Rust code, rebuild and restart the app
services (add `worker-secrets` only if you changed `.dev-secrets/`):

```bash
docker compose -f deploy/docker-compose.yml --profile app --profile ui up -d --force-recreate unbak-build unbak-server unbak-worker
```

Pass the same `--profile` flags to `down`, or the app and UI containers keep running:

```bash
docker compose -f deploy/docker-compose.yml --profile app --profile ui down
```

### 5.6 Keys (KEK) for local work

Code that touches secrets loads the KEK from the file named by `UNBAK_KEK_FILE`. Make a
**development-only** keyring as shown in [deploy/README.md §1](../deploy/README.md), keep it under
`.dev-secrets/` and never reuse it anywhere else. The loader rejects files that are group-writable or have
any world permission, so keep the mode at `0400` or `0600`.

## 6. Test

### 6.1 The everyday loop

For the full list of CI-enforced pre-PR commands, see [AGENTS.md](../AGENTS.md#checks-before-every-pr)
and [ci.md#pre-pr-verification-commands](ci.md#pre-pr-verification-commands) (including rustdoc with
`RUSTDOCFLAGS="-D warnings"`, `cargo deny`, UI `format:check`/`build`/`test:e2e`, `lychee`, and
`deploy/helm/verify_render.py`).

While iterating locally, use quick inner-loop commands such as auto-formatting (`cargo fmt --all`
and `cd ui && npm run format` rewrite files locally; CI enforces `--check` and `format:check`) or
running a single crate or test:

```bash
cargo fmt --all
cargo fmt --manifest-path fuzz/Cargo.toml --all
```

```bash
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps --locked
```

```bash
cargo test -p unbak-policy
```

```bash
cargo test -p source-mssql-bak --test v1_features -- some_test_name
```

For quick UI iteration before running the full CI UI suite (which also runs `npm run test:e2e`):

```bash
cd ui && npm run format:check && npm run lint && npm run check:unused && npm run typecheck && npm test && npm run build
```

### 6.2 Synthetic backups (the factory)

Decoder and end-to-end tests read synthetic `.bak` files from a local cache
(`$UNBAK_TESTDATA_CACHE/p0`, default `~/.cache/unbak-testdata/p0`). They are not committed.
Generate them once with Docker (this pulls a SQL Server image and runs it with no network):

```bash
python3 testdata/factory/generate.py
```

Tests that need the cache skip or report clearly when it is missing. Details and the dataset
specification are in [testdata/README.md](../testdata/README.md).

### 6.3 Docker-backed integration tests

These are `#[ignore]` tests. The fast ones are named `smoke_*` and run on every PR (in parallel
with `rust`, scoped to the `smoke_`-bearing crates enforced by `.github/scripts/check_ignored_tests.py`);
the nightly workflow runs all of them. They start their own containers with the `docker` CLI:

```bash
cargo test -p sink-clickhouse -p unbak-testkit -p unbak-worker --all-features --locked -- --ignored smoke_
```

```bash
cargo test --workspace --all-features --locked -- --ignored   # everything, like nightly
```

### 6.4 Fuzzing (optional)

`fuzz/` is its own workspace and runs on a shared dated nightly toolchain (`nightly-2026-12-24`)
pinned in `.github/actions/run-fuzz-target/action.yml` for both `.github/workflows/ci.yml` and
`.github/workflows/nightly.yml` (enforced by `python3 .github/scripts/check_toolchain_sync.py`).
Pass `+nightly-2026-12-24` explicitly because the root `rust-toolchain.toml` pins stable `1.100.1`
(and we intentionally do not add a `fuzz/rust-toolchain.toml` so `fmt` and `clippy` on `fuzz/`
continue to run on `1.100.1`). When bumping the fuzz nightly date in a PR, update
`.github/actions/run-fuzz-target/action.yml` (both the `toolchain:` pin and the
`cargo +nightly-YYYY-MM-DD` invocation); `cache-prune.yml` bounds `v0-rust-fuzz-*` caches on
`refs/heads/main` to the newest two entries after merge:

```bash
cd fuzz && cargo +nightly-2026-12-24 fuzz list
```

```bash
cd fuzz && cargo +nightly-2026-12-24 fuzz run --target x86_64-unknown-linux-gnu mssql_xpress -- -max_total_time=60
```

### 6.5 Benchmarks (optional)

Performance benchmarks live in `crates/<crate>/benches/` as zero-dependency `[[bench]]` targets (`harness = false`) executed in release mode by Nightly (`benchmarks` job), keeping wall-clock performance assertions out of `cargo test` and keeping `#[ignore]` reserved for Docker and factory integration tests:

```bash
cargo bench --workspace --benches --all-features --locked
```

Or run an individual benchmark target:

```bash
cargo bench -p source-mssql-bak --bench columnstore_bitpack_decode
cargo bench -p source-mssql-bak --bench columnstore_rle_decode
cargo bench -p source-mssql-bak --bench container_index
cargo bench -p source-mssql-bak --bench decode_throughput
cargo bench -p source-mssql-bak --bench lob_decode
cargo bench -p source-mssql-bak --bench metadata_scan
cargo bench -p source-mssql-bak --bench selective_planning
cargo bench -p source-mssql-bak --bench selective_uncompressed_cache
cargo bench -p source-mssql-bak --bench selective_windowed_backpressure
cargo bench -p source-mssql-bak --bench multi_partition_range_read
cargo bench -p source-postgres --bench pgcopy_stream_decode
cargo bench -p source-postgres --bench spawn_blocking_decode
cargo bench -p source-postgres --bench wal_cdc_decode
cargo bench -p source-postgres --bench wal_cdc_spawn_blocking
cargo bench -p sink-clickhouse --bench coalescing_throughput
cargo bench -p sink-iceberg --bench distributed_commit_throughput
cargo bench -p sink-iceberg --bench partition_writer_throughput
cargo bench -p sink-iceberg --bench sequential_commit_throughput
cargo bench -p unbak-classify --bench classify_wide_table
cargo bench -p unbak-core --bench projection_lookup
cargo bench -p unbak-deid --bench character_substitution_unicode
cargo bench -p unbak-deid --bench concurrent_key_fetch
cargo bench -p unbak-deid --bench deid_batch_throughput
cargo bench -p unbak-deid --bench deid_throughput_50k
cargo bench -p unbak-deid --bench geo_kdtree
cargo bench -p unbak-keys --bench batch_rotation
cargo bench -p unbak-keys --bench external_token_cache
cargo bench -p unbak-policy --bench fk_propagation_scaling
cargo bench -p unbak-policy --bench policy_compilation_scaling
cargo bench -p unbak-policy --bench predicate_throughput
cargo bench -p unbak-server --bench active_runs_latency
cargo bench -p unbak-server --bench apply_schema_changes_latency
cargo bench -p unbak-server --bench audit_query_latency
cargo bench -p unbak-server --bench audit_verify_contention
cargo bench -p unbak-server --bench commit_run_contention
cargo bench -p unbak-server --bench complete_discovery_contention
cargo bench -p unbak-server --bench complete_partition_contention
cargo bench -p unbak-server --bench diagnostic_run_logs_latency
cargo bench -p unbak-server --bench lease_partition_contention
cargo bench -p unbak-server --bench list_runs_latency
cargo bench -p unbak-server --bench notification_burst_isolation
cargo bench -p unbak-server --bench notification_routing_contention
cargo bench -p unbak-server --bench openapi_latency
cargo bench -p unbak-server --bench pipeline_mutation_contention
cargo bench -p unbak-server --bench policy_inheritance_scaling
cargo bench -p unbak-server --bench policy_mutation_contention
cargo bench -p unbak-server --bench privacy_similarity_scaling
cargo bench -p unbak-server --bench retry_failed_partitions_latency
cargo bench -p unbak-server --bench run_deactivation_contention
cargo bench -p unbak-server --bench run_logs_contention
cargo bench -p unbak-server --bench run_planning_secret_lookup
cargo bench -p unbak-server --bench scheduled_pipeline_batch_latency
cargo bench -p unbak-server --bench scim_group_sync_latency
cargo bench -p unbak-server --bench store_memory_scaling
cargo bench -p unbak-server --bench timeout_watchdog_latency
cargo bench -p unbak-server --bench transform_preset_usage_latency
cargo bench -p unbak-worker --bench aggregate_store_spilled_reads
cargo bench -p unbak-worker --bench aggregate_transform_hot_path
cargo bench -p unbak-worker --bench dead_letter_bisect
cargo bench -p unbak-worker --bench deid_pipeline_overlap
cargo bench -p unbak-worker --bench discovery_table_concurrency
cargo bench -p unbak-worker --bench kept_key_store_spilled_reads
cargo bench -p unbak-worker --bench probe_runtime_setup
cargo bench -p unbak-worker --bench subset_hot_path
cargo bench -p unbak-worker --bench watermark_hot_path
cargo bench -p unbak-worker --bench wave_shared_pool
cargo bench -p unbak-worker --bench work_claim_roundtrips
```

### 6.6 UI end-to-end

CI runs the Playwright E2E suite on every PR when `ui/` is present:

```bash
cd ui && npx playwright install chromium && npm run test:e2e
```

### 6.7 Docs and the deck

If you edited `docs/deck/source/`, rebuild the deck and commit the result (CI checks it is current):

```bash
python3 docs/deck/build.py
```

Check doc-sync contracts (`.github/CODEOWNERS` paths, UI screen inventory and screen counts in `ui/README.md`, plan docs, and deck slides, classification labels, RBAC permissions, realtime event kinds, superseded engine/crate terms, deploy toolchain pins, stale probe wording, documented `unbak-server` / `unbak-worker` CLI flags, UI CI commands across `.github/workflows/ci.yml`, `ui/package.json`, `docs/ci.md`, and `ui/README.md`, and workspace `[[bench]]` targets) the way CI does:

```bash
python3 .github/scripts/check_doc_sync.py
```

Check relative Markdown links the way CI does:

```bash
lychee --offline --no-progress './**/*.md'
```

### 6.8 Helm chart verification

CI lints the Helm chart and verifies that rendered flags match the `unbak-server` / `unbak-worker`
CLI contract (requires Helm 3 and PyYAML):

```bash
python3 deploy/helm/verify_render.py
```

## 7. Before you open a PR

Enable the repository's versioned native Git hooks once per clone (done automatically by
`bash .agents/install.sh`):

```bash
git config core.hooksPath .githooks
```

The hooks run automatically during normal Git workflows:
- `pre-commit`: checks staged Rust formatting (`cargo fmt --all --check` for workspace and `fuzz/`), `ui/` formatting and lint (`npm run format:check && npm run lint`), `docs/deck/unbak-plan.html` freshness when `docs/deck/source/` is staged, `deploy/dev` Python unit tests (`python3 -m unittest discover -s deploy/dev -p 'test_*.py' -v`) when `deploy/dev/*.py` files are staged, doc-sync contracts (`python3 .github/scripts/check_doc_sync.py`) when watched code, docs, or `.github/CODEOWNERS` are staged, and offline Markdown links (`lychee --offline --no-progress`, required) when `.md` files are staged.
- `commit-msg`: verifies non-merge commits include a DCO `Signed-off-by:` trailer (`git commit -s`).
- `pre-push`: runs path-scoped static checks before pushing — `python3 .github/scripts/check_ignored_tests.py` when Rust or workflow/script files change (requires only `python3`, without PyYAML, for Rust-only pushes); workspace `cargo check --locked --bin unbak --bin unbak-server --bin unbak-worker`, `cargo clippy --workspace --all-targets --all-features --locked -- -D warnings`, `cargo deny --all-features --locked check`, and `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps --locked`; `fuzz/` `cargo clippy` and `cargo deny` (including when root `Cargo.toml`/`Cargo.lock`, `rust-toolchain.toml`, `clippy.toml`, `crates/*/Cargo.toml`, or fuzz path-dependent crates change); non-mutating UI OpenAPI schema verification against `ui/src/api/generated/schema.ts` when `ui/src/api/openapi.json`, `ui/src/api/generated/schema.ts`, `ui/package.json`, or `ui/package-lock.json` change (remediate with `(cd ui && npm run gen:api)`), `(cd ui && npm run check:unused)`, and `(cd ui && npm run typecheck)`; `python3 .github/scripts/check_release_version.py` when `Cargo.toml`, `deploy/helm/unbak/Chart.yaml`, `ui/package.json`, `ui/package-lock.json`, `.github/scripts/check_release_version.py`, or workflow files change (requires only `python3` for manifest-only changes); `.github/scripts/` workflow and container-pin policy checks and unit tests when `.github/workflows/*`, `.github/actions/*`, `.github/dependabot.yml`, `.github/scripts/*`, `.githooks/*`, `Dockerfile`, `Dockerfile.release`, or `deploy/docker-compose.yml` change (requires `python3` and PyYAML); `python3 .github/scripts/check_toolchain_sync.py` when `rust-toolchain.toml`, `Cargo.toml`, `Dockerfile`, `deploy/docker-compose.yml`, `migrations/*`, `.github/workflows/*`, or `.github/scripts/*` change (requires `python3` and PyYAML); `docker compose -f deploy/docker-compose.yml --profile app --profile ui config --quiet` when `deploy/docker-compose.yml` changes (requires Docker with the Compose v2 plugin); and `python3 deploy/helm/verify_render.py` when `deploy/helm/*`, `crates/unbak-server/src/main.rs`, or `crates/unbak-worker/src/main.rs` change (requires `python3`, PyYAML, and `helm`/`HELM_BIN`).

Run the canonical CI-enforced checks in [AGENTS.md](../AGENTS.md#checks-before-every-pr) and
[ci.md#pre-pr-verification-commands](ci.md#pre-pr-verification-commands) (Rust fmt/clippy/test/doc,
`cargo deny`, UI `gen:api:check`/`format:check`/`lint`/`check:unused`/`typecheck`/`test`/`build`/`test:e2e`,
`docs/deck/build.py`, `python3 .github/scripts/check_doc_sync.py`,
`lychee --offline --no-progress './**/*.md'`, `python3 deploy/helm/verify_render.py`, and
`python3 -m unittest discover -s deploy/dev -p 'test_*.py' -v`), sign off
every commit with `git commit -s`, and use a Conventional Commits PR title. The full process, review
rules and the DCO are in [CONTRIBUTING.md](../CONTRIBUTING.md).

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| `couldn't find remote ref` or odd errors when cloning or fetching | Your Git is too old for SHA-256 repositories. Upgrade Git (2.42+). |
| `error: the lock file needs to be updated` with `--locked` | You changed a `Cargo.toml`. Run `cargo build` once without `--locked`, review the `Cargo.lock` diff and commit it. |
| A clippy warning about `std::env::var` (`disallowed_methods`) | Library code must not read environment variables ad hoc. Take the value as configuration from the binary instead; see the coding guidelines. |
| Decoder or E2E tests say the factory cache is missing | Run `python3 testdata/factory/generate.py` (needs Docker), or set `UNBAK_TESTDATA_CACHE` to where your cache lives. |
| `smoke_*` tests fail to start a container | Make sure Docker is running and your user can run `docker` without `sudo`. |
| Port 5432, 8125, 9000, 9001, 9002 or 8080 is already in use | Stop the other service, or change the host port: for 8125 set `UNBAK_CH_HTTP_PORT` in `deploy/.env`; for the others use a compose override file. |
| The UI shows mock data while the server is running | Start it with `VITE_USE_MOCKS=false`. |
| The KEK file is rejected | The mode must not allow group write or any world access: `chmod 0400` it. |
