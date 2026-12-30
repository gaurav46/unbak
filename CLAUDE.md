# CLAUDE.md

unbak (open source, Apache-2.0): backups and databases → governed, documented, optionally de-identified
datasets in ClickHouse and Iceberg.
The plan is in `docs/plan/` (start at `docs/plan/README.md`). Decisions are in `docs/adr/`.
How to contribute: `CONTRIBUTING.md`. How to write code: `docs/CODING_GUIDELINES.md` (follow it).
How to set up, build, run and test: `docs/DEVELOPMENT.md`. CI: `docs/ci.md`.
Shared agent guidelines and full pre-PR command list: `AGENTS.md`.

## Layout

- `crates/` Rust workspace: `unbak-core` (traits, byte budget, `Sensitive<T>`), `unbak-types`, `unbak-keys`,
  `unbak-policy`, `unbak-deid`, `unbak-classify`, `source-mssql-bak`, `source-postgres`, `sink-clickhouse`,
  `sink-iceberg`, `unbak-server` (Axum), `unbak-worker`, `unbak-cli` (`unbak` binary), `unbak-testkit`
- `ui/` React + TS + Vite · `deploy/` compose + helm · `fuzz/` cargo-fuzz (own workspace, nightly) ·
  `migrations/` metadata DB · `testdata/factory/` synthetic backup factory · `docs/formats/` format notes
- `docs/deck/` stakeholder deck: edit `docs/deck/source/`, then run `python3 docs/deck/build.py`

## Non-negotiables

- **No real PHI/PII anywhere in the repo, tests, logs or PRs.** Use only factory-generated synthetic data.
- **Nothing internal** (ADR 0009): this repo is public. Never add company or customer names, internal system
  names, hostnames, real backups or real schemas, in code, docs, tests, commit messages or PRs.
- **Keys and secrets** (ADR 0008): never store, log or return plaintext. Use envelope encryption in the
  metadata DB, with the KEK only from `UNBAK_KEK_FILE`, unwrapped into zeroizing `SecretBytes` buffers
  (`unbak-keys` and `unbak-worker` enforce `#![forbid(unsafe_code)]` and run no `mlockall` or
  `setrlimit` startup hook; operators enforce swap-off and core-dump limits at the container or OS level).
- **Deny by default** (ADR 0006): never decode or emit a column or row that the approved policy doesn't allow.
- **No `unsafe`** anywhere (workspace `forbid`). Use checked arithmetic and validate every length read from a file.
- **No `std::env::var` in library code** (`clippy.toml`). Binaries take flags; secrets come from files, never flag values.
- **Every allocation that scales with data goes through `ByteBudget`.**
- **Sensitive values** use the `Sensitive<T>` wrapper. Never put them in `format!`, logs, errors or metric labels.
- **Clean room** (ADR 0007): never copy or translate GPL code (OrcaMDF, Internals Viewer).
- Changing the trait contracts (`Source`, `Sink`, `Transform`, `TypeMapper`, `KeyProvider`) needs an ADR and the architect's review, in its own PR.
- Everything is partition-aware (ADR 0010): sources plan partitions, workers lease them, and the sink commits once per run.
- Stay inside your workstream's owned paths (see `.claude/agents/`).

## Checks before every PR

Enable the versioned native Git hooks once per clone with `git config core.hooksPath .githooks`
(configured automatically by `bash .agents/install.sh`). They run staged checks on `pre-commit`
(`cargo fmt --all --check` for workspace and `fuzz/`, `cd ui && npm run format:check && npm run lint`,
`docs/deck/build.py` freshness, `deploy/dev` Python unit tests, `check_doc_sync.py`, and required offline
`lychee` for Markdown commits), enforce DCO `Signed-off-by` on `commit-msg`, and run path-scoped static
checks on `pre-push` (`python3 .github/scripts/check_ignored_tests.py` on Rust or workflow/script
changes; `cargo check --locked --bin unbak --bin unbak-server --bin unbak-worker`, `cargo clippy`, `cargo deny --all-features --locked check`, and
`RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps --locked`; `fuzz/` `clippy`
and `cargo deny` on fuzz, manifest/lockfile, or fuzz path-dependency changes; non-mutating UI OpenAPI
schema verification (`openapi-typescript` and `cmp -s` against `ui/src/api/generated/schema.ts`,
remediated with `(cd ui && npm run gen:api)`) when `ui/src/api/openapi.json`,
`ui/src/api/generated/schema.ts`, `ui/package.json`, or `ui/package-lock.json` change and
`cd ui && npm run check:unused && npm run typecheck`; `.github/scripts/` workflow/container/release policy checks and unit
tests; `python3 .github/scripts/check_toolchain_sync.py` on `rust-toolchain.toml`, `Cargo.toml`,
`Dockerfile`, `deploy/docker-compose.yml`, `migrations/*`, or workflow/script changes;
`docker compose -f deploy/docker-compose.yml --profile app --profile ui config --quiet` on
`deploy/docker-compose.yml` changes; and `python3 deploy/helm/verify_render.py`).

PR titles use Conventional Commits (CI checks this). Before pushing, run the canonical CI-enforced
checks in [AGENTS.md](AGENTS.md#checks-before-every-pr) and
[docs/ci.md#pre-pr-verification-commands](docs/ci.md#pre-pr-verification-commands)
(Rust fmt/clippy/test/doc, fuzz fmt/clippy, `cargo deny`, UI checks including `npm run gen:api:check`,
`npm run format:check`, lint, `npm run check:unused`, typecheck, tests, build, and Playwright E2E, Helm render verification,
workflow/container pin, toolchain sync, manifest version, and `#[ignore]` policy checks
(`check_workflow_timeouts.py`, `check_workflow_pins.py`, `check_container_pins.py`,
`check_toolchain_sync.py`, `check_release_version.py`, `check_ignored_tests.py`),
`deploy/dev` Python unit tests, deck build, `check_doc_sync.py`, and offline `lychee` link checks).

Docker-backed tests are `#[ignore]` and named `smoke_*` when quick: `cargo test -p sink-clickhouse -p unbak-testkit -p unbak-worker --all-features --locked -- --ignored smoke_`.
Tagged `v*` releases (and manual `workflow_dispatch` dry-runs) run `.github/workflows/release.yml`: `prepare` validates `Cargo.toml` (`[workspace.package].version` and internal `crates/` `[workspace.dependencies]` pins), `deploy/helm/unbak/Chart.yaml`, `ui/package.json`, and `ui/package-lock.json` via `check_release_version.py`; `build-binaries`, `sbom`, and `package-helm` build cross-platform archives, cross-target Rust CycloneDX SBOMs (`--target all`), and the validated `unbak-<version>.tgz` Helm chart archive in parallel; read-only `build-containers` (`needs: [prepare, build-binaries]`) then packages the pre-built Linux `amd64` and `arm64` binaries into multi-arch (`linux/amd64`, `linux/arm64`) OCI archives + per-architecture container SPDX SBOMs via `Dockerfile.release`; gated `publish-containers` and `publish-helm-oci` push, sign with keyless `cosign`, and attest SLSA provenance for GHCR images (`ghcr.io/gaurav46/unbak-server`, `unbak-worker`) and the Helm chart (`oci://ghcr.io/gaurav46/charts/unbak`) only after all builds succeed; `bundle-dry-run` (on manual dry-runs) and `publish-release` (on `v*` tags) stage all binary archives, `unbak-<version>.tgz`, and all seven SBOMs flat in `dist/` with unified `SHA256SUMS`, and `publish-release` adds keyless `cosign` signing and SLSA build provenance (`sha256sum -c SHA256SUMS`, `cosign verify-blob`, and `gh attestation verify` cover every binary archive, `unbak-<version>.tgz`, and all seven SBOMs).
Commits are signed off (`git commit -s`).

## Subagents

`.claude/agents/`: architect, mssql-format, sink-engineer, governance, control-plane, frontend,
test-factory, security-reviewer. See `docs/plan/05-subagents.md` for ownership and the parallel workflow.
