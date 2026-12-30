# `verify-unbak` Feature Map

This directory maps `unbak`'s primary user-facing features to repeatable, harness-grounded verification flows. Every feature file pairs real user entry points with exact Playwright, `curl`/`jq`, or `unbak` CLI commands and observable results.

## Baseline Preconditions

Before driving any feature:
1. Launch an isolated instance with [../scripts/launch.sh](../scripts/launch.sh) (`--mode live` for full-stack `unbak-server` + Vite UI / REST API / CLI, or `--mode mock` when driving seeded MSW UI fixtures such as the 1,040-column `WideClinicalRegistry` catalog or pre-seeded v2/v3 approval queue).
2. Run [../scripts/doctor.sh](../scripts/doctor.sh) against `$STATE_FILE` and confirm it exits `0` (`HEALTHY`).
3. Keep `PROOF_DIR` outside `SCRATCH_DIR` and never use real PHI/PII, real backups, or production credentials (ADR 0009).
4. Drive the Governance Console UI over `http://127.0.0.1:<UI_PORT>` or `http://localhost:<UI_PORT>` so the browser Web Crypto API (`crypto.subtle`) is available for `ML-KEM-768` credential encryption.

## Driving Conventions

- **Web UI (Playwright):** Target accessible roles (`getByRole`), form labels (`getByLabel`), headings, and route paths (`/connections`, `/catalog`, `/classifications`, `/policies`, `/presets`, `/approvals`, `/pipelines`, `/usage`, `/keys`, `/users`, `/alerts`, `/security`, `/system`, `/account`). Public paths include `/auth/oidc/callback`. Avoid fragile pixel coordinates or utility CSS classes. Wait until the lazy-load status is gone (`Loading ${screen label}…` such as `Loading Data Usage…`, or the generic `Loading screen…`) before asserting lazy-loaded screen content.
- **Control-Plane API (`curl`/`jq`):** Authenticate via `POST /api/auth/login` reading passwords from `$ADMIN_PW_FILE` or `$APPROVER_PW_FILE` (never inline secrets in shell history). Pass `Authorization: Bearer ${TOKEN}` and assert HTTP status + JSON fields with `jq -e`.
- **CLI (`unbak`):** Always pass `--json` when capturing machine-verifiable proof artifacts (`schema_version = "1"`). Remember that `catalog`, `plan`, and `run` require `--demo` in standalone mode, while `verify`, `openapi`, and `lake views` run without `--demo`. Remote commands (`auth`, `connections`, `sinks`, `policies`, `pipelines`, `runs`, `keys`, `system`) talk to a live `unbak-server` via `--server` / `UNBAK_SERVER_URL` and `UNBAK_TOKEN` or `unbak auth login`.

## Proof and Skip Reporting

- **Proof artifacts:** Save screenshots (`.png`) and redacted command/API outputs (`.json`, `.txt`) into `$PROOF_DIR`. Confirm both the immediate UI/response state and durable side effects (such as persistence across reload or a verified `ML-DSA-65` audit entry).
- **Skip reporting:** If a sub-feature cannot be driven in the current environment (for example, Docker-backed SQL Server backup factory or live ClickHouse/Iceberg sink probes in a sandbox without Docker), report it explicitly as `SKIPPED` with the exact missing prerequisite rather than silently omitting it or faking a pass.

## Feature Entry Contract

Every feature file in this directory follows the same structure:
1. H1 title (`# <Feature Name>`) followed by a one-paragraph user-POV description.
2. `## Sub-features` — short IDs with one-line behavior descriptions.
3. `## How to get to it (user POV)` — every user entry point (routes, nav links, API paths, CLI subcommands).
4. `## Driving it with <harness>` — starts with `Preconditions:` and uses labeled bullets pairing each user action with an exact command and observable result.
5. `## Gotchas` — real repository traps, seed/mode preconditions, or edge cases.

## Feature Index

| Feature | Surfaces | Primary Mode | File |
|---|---|---|---|
| Encrypted Auth, RBAC & PQC Security Audit | Web UI, REST API | `live` (also `mock`) | [auth-and-pqc-security.md](auth-and-pqc-security.md) |
| Source Connections, Sinks & Catalog Explorer | Web UI, REST API | `live` + `mock` (seeded catalog) | [connections-and-catalog.md](connections-and-catalog.md) |
| Classification Queue | Web UI, REST API | `live` (empty until discovery) + `mock` | [classification-queue.md](classification-queue.md) |
| Deny-by-Default Policies & Four-Eyes Approvals | Web UI, REST API | `live` + `mock` (seeded v2/v3 queue) | [policies-and-four-eyes-approvals.md](policies-and-four-eyes-approvals.md) |
| Transform Presets | Web UI, REST API | `live` (built-in presets) | [transform-presets.md](transform-presets.md) |
| Pipelines & Runs | Web UI, REST API | `live` (empty until a pipeline exists) + `mock` | [pipelines-and-runs.md](pipelines-and-runs.md) |
| Data Usage | Web UI, REST API | `live` (empty until committed runs) | [data-usage.md](data-usage.md) |
| Offline and remote CLI: Plan, Run, Verify, OpenAPI & System | CLI (`unbak`) | `live` or standalone binary | [cli-plan-run-verify.md](cli-plan-run-verify.md) |
