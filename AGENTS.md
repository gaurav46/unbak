# AGENTS.md

unbak (open source, Apache-2.0): backups and databases → governed, documented, optionally de-identified
datasets in ClickHouse and Iceberg.

Start here for repository-wide rules and CI-enforced checks.
- Plan: [docs/plan/README.md](docs/plan/README.md) · Decisions: [docs/adr/](docs/adr/)
- How to contribute: [CONTRIBUTING.md](CONTRIBUTING.md) · Coding guidelines: [docs/CODING_GUIDELINES.md](docs/CODING_GUIDELINES.md)
- Local setup, build, run, and test: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) · CI details: [docs/ci.md](docs/ci.md)
- Claude-specific subagent ownership: [CLAUDE.md](CLAUDE.md)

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

## Checks before every PR

Enable the versioned native Git hooks once per clone with `git config core.hooksPath .githooks`
(configured automatically by `bash .agents/install.sh`). They run staged checks on `pre-commit`
(`cargo fmt --all --check` for workspace and `fuzz/`, `cd ui && npm run format:check && npm run lint`,
`cd python && ruff format --check . && ruff check .` (preferring `.venv-python-sdk/bin/ruff`), `gofmt -l` on staged Go files in `terraform-provider-unbak/`,
`docs/deck/build.py` freshness, `deploy/dev` Python unit tests, `check_doc_sync.py`, and required offline
`lychee` for Markdown commits), enforce DCO `Signed-off-by` on `commit-msg`, and run path-scoped static
checks on `pre-push` (`python3 .github/scripts/check_ignored_tests.py` on Rust or workflow/script
changes; `cargo check --locked --bin unbak --bin unbak-server --bin unbak-worker`, `cargo clippy`, `cargo deny --all-features --locked check`, and
`RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps --locked`; `fuzz/` `clippy`
and `cargo deny` on fuzz, manifest/lockfile, or fuzz path-dependency changes including `crates/unbak-policy/*`; non-mutating UI OpenAPI
schema verification against `ui/src/api/generated/schema.ts` when `ui/src/api/openapi.json`,
`ui/src/api/generated/schema.ts`, `ui/package.json`, or `ui/package-lock.json` change — fix with
`(cd ui && npm run gen:api)` — and `cd ui && npm run check:unused && npm run typecheck`; `cd python && ruff format --check . && ruff check . && pytest -v` (preferring `.venv-python-sdk/bin/`) on `python/*` or `docs/api/openapi.json` changes; `cd terraform-provider-unbak && gofmt -l .` (must be empty) + `go vet ./... && go test -count=1 ./...` on `terraform-provider-unbak/*` or `docs/api/openapi.json` changes; `python3 .github/scripts/check_release_version.py` on `Cargo.toml`, `deploy/helm/unbak/Chart.yaml`,
`ui/package.json`, `ui/package-lock.json`, the Python package version files
(`python/unbak-sdk/pyproject.toml`, `python/unbak-sdk/src/unbak_sdk/__init__.py`,
`python/apache-airflow-providers-unbak/pyproject.toml`,
`python/apache-airflow-providers-unbak/src/airflow/providers/unbak/__init__.py`,
`python/apache-airflow-providers-unbak/src/airflow/providers/unbak/get_provider_info.py`,
`python/dagster-unbak/pyproject.toml`, `python/dagster-unbak/src/dagster_unbak/__init__.py`),
`.github/scripts/check_release_version.py`, or workflow changes; `python3 .github/scripts/check_toolchain_sync.py` on `rust-toolchain.toml`, `Cargo.toml`,
`Dockerfile`, `deploy/docker-compose.yml`, `migrations/*`, or workflow/script changes (verifying
both stable Rust `1.100.1` parity, a single shared dated `nightly-YYYY-MM-DD` pin across fuzz
workflows and `cargo +nightly-YYYY-MM-DD` invocations, and exact `X.Y.Z` pins on `mlugg/setup-zig`
and `taiki-e/install-action` (`<tool>@X.Y.Z`) steps);
`docker compose -f deploy/docker-compose.yml --profile app --profile ui config --quiet` on
`deploy/docker-compose.yml` changes; `.github/scripts/` workflow/container policy checks and unit
tests (including `prune_main_caches.py` retention of the newest two `v0-rust-integration-full-*`,
`v0-rust-nightly-benchmarks-*`, `v0-rust-fuzz-*`, `setup-go-*`, `setup-python-*` (per `<os>-<arch>`), and `node-cache-Linux-x64-npm-*` entries on
`refs/heads/main`, plus pruning of verified closed PR caches) on `.github/workflows/*`, `.github/actions/*`,
`.github/dependabot.yml`, `.github/scripts/*`, `.githooks/*`, `Dockerfile`, `Dockerfile.release`, or `deploy/docker-compose.yml` changes; and `python3 deploy/helm/verify_render.py`).

Before pushing or opening a PR, run the active checks enforced by [`.github/workflows/ci.yml`](.github/workflows/ci.yml)
(also listed in [docs/ci.md#pre-pr-verification-commands](docs/ci.md#pre-pr-verification-commands)):

### Rust & fuzz (`rust` and `deny` jobs)

```bash
cargo fmt --all --check
cargo check --locked --bin unbak --bin unbak-server --bin unbak-worker
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo fmt --manifest-path fuzz/Cargo.toml --all --check
cargo clippy --manifest-path fuzz/Cargo.toml --all-targets --locked -- -D warnings
cargo test --workspace --all-features --locked
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps --locked
cargo deny --all-features --locked check
cargo deny --manifest-path fuzz/Cargo.toml --all-features --locked --config deny.toml check
```

### UI (`ui-checks`, `ui-unit`, `ui-e2e`, and `ui` jobs)

CI runs `ui-unit` as a 4-way `fail-fast: false` matrix (`npm test -- --shard=<1..4>/4 --maxWorkers=2`) across the `node` and `jsdom` Vitest projects; locally, `npm test` runs both projects together:

```bash
cd ui
npm ci
npm run gen:api:check
npm run format:check   # auto-format locally with: npm run format
npm run lint
npm run check:unused
npm run typecheck
npm test
npm run build
npx playwright install --with-deps chromium   # once per machine
npm run test:e2e
```

### Docs & deck (`docs` job)

```bash
python3 docs/deck/build.py
git diff --exit-code -- docs/deck/unbak-plan.html
python3 .github/scripts/check_doc_sync.py
lychee --offline --no-progress './**/*.md'
```

### Helm (`helm` job, requires Helm 3 and PyYAML)

```bash
python3 deploy/helm/verify_render.py
```

### Workflows (`workflows` job, requires PyYAML)

Pull requests in `.github/workflows/ci.yml` and `.github/workflows/codeql.yml` use
`.github/scripts/detect_changed_scopes.py` to run only scopes affected by changed paths (skipping
`select_runner.py` when `rust` is `false`, running fuzz `fmt`, `clippy`, and `cargo-deny` on
`ubuntu-latest` through `rust` and `deny` on fuzz-only pull requests while skipping root workspace
checks, aggregating every active CI job behind the unified `if: always() && !cancelled()`
`ci-required` (`CI · required`) check — the single required CI check for `main`, alongside
`PR title · Conventional Commits`, `No internal names`, and `codeql-required` (`CodeQL · required`)
when `ENABLE_CODE_SCANNING=true` — while keeping
the five existing scope pass-through aggregators `rust-gate`, `deny-gate`, `docs-gate`,
`fuzz-smoke`, and `ui` intact during rollout and leaving `dco` and `internal-terms` independent),
while `push` to `main`, `merge_group`, `schedule`, and `workflow_dispatch` enable all present
scopes.

`check_toolchain_sync.py` checks `.github/workflows/*.yml` and `.github/actions/*/action.yml`,
rejecting bare `nightly`, enforcing one shared dated `nightly-YYYY-MM-DD` pin (currently in
`.github/actions/run-fuzz-target/action.yml`, shared by `ci.yml` and `nightly.yml`; do not add
`fuzz/rust-toolchain.toml`, because `fuzz/` `fmt` and `clippy` run on stable `1.100.1`), and
requiring exact `X.Y.Z` pins on `mlugg/setup-zig` and `taiki-e/install-action` (`<tool>@X.Y.Z`) steps.

`.github/required-checks.yml` is the declarative manifest for `main` required status checks
(`CI · required`, `PR title · Conventional Commits`, and `No internal names`, all `app_id: 15368`,
without redundant `Detect components` or `Docs · deck up to date, links`). `check_branch_protection.py`
validates the manifest statically against `.github/workflows/ci.yml` and `.github/workflows/pr-title.yml`
in `ci.yml` (`workflows` job), runs read-only live drift checks in `nightly.yml` using `RUNNER_CHECK_TOKEN`
(exiting cleanly with a notice when unset), and provides an explicit human-only `--apply` mode for
maintainers (disabled inside GitHub Actions; see [docs/ci.md#one-time-repository-settings](docs/ci.md#one-time-repository-settings)).

```bash
python3 .github/scripts/detect_changed_scopes.py --event-name pull_request --base-sha main --head-sha HEAD
python3 .github/scripts/check_workflow_timeouts.py
python3 .github/scripts/check_workflow_pins.py
python3 .github/scripts/check_container_pins.py
python3 .github/scripts/check_toolchain_sync.py
python3 .github/scripts/check_release_version.py
python3 .github/scripts/check_ignored_tests.py
python3 .github/scripts/check_branch_protection.py
python3 -m unittest discover -s .github/scripts -p 'test_*.py' -v
```

### Compose (`compose` job, requires Docker Compose)

```bash
docker compose -f deploy/docker-compose.yml --profile app --profile ui config --quiet
docker compose -f deploy/docker-compose.yml up -d --wait --wait-timeout 120
python3 .github/scripts/verify_migrations_roundtrip.py
docker compose -f deploy/docker-compose.yml down -v
```

Before tagging a `v*` release, verify all manifests match the target version (`python3 .github/scripts/check_release_version.py <version>`). See [docs/ci.md#release-workflow-and-local-container-builds](docs/ci.md#release-workflow-and-local-container-builds) for the staged OCI promotion flow and `sha256sum -c SHA256SUMS` / `cosign verify-blob` / `gh attestation verify` commands covering binary archives and all seven SBOMs.

### Deploy scripts (`deploy-scripts` job)

```bash
python3 -m unittest discover -s deploy/dev -p 'test_*.py' -v
```

### Python SDK and orchestrators (`python-sdk` job)

CI pins Python `3.14` on Linux (`x86_64-manylinux_2_17` wheels locked in `python/requirements-ci.txt`) and builds and installs the three local packages offline with `--no-deps --no-build-isolation`. On Linux `x86_64` with Python `3.14`, mirror CI with:

```bash
python3 -m venv .venv-python-sdk
.venv-python-sdk/bin/pip install --require-hashes --no-deps -r python/requirements-ci.txt
.venv-python-sdk/bin/pip install --no-deps --no-build-isolation \
  ./python/unbak-sdk \
  ./python/apache-airflow-providers-unbak \
  ./python/dagster-unbak
(cd python && ../.venv-python-sdk/bin/pytest -v && ../.venv-python-sdk/bin/ruff format --check . && ../.venv-python-sdk/bin/ruff check .)
```

Contributors on macOS or other non-Linux hosts cannot install the Linux-targeted `x86_64-manylinux_2_17` wheels from `python/requirements-ci.txt` directly; use the editable local setup in [python/README.md](python/README.md) instead.

When updating direct Python CI dependencies in `python/requirements-ci.in`, regenerate `python/requirements-ci.txt` with:

```bash
uv pip compile python/requirements-ci.in \
  --generate-hashes \
  --python-version 3.14 \
  --python-platform x86_64-manylinux_2_17 \
  --output-file python/requirements-ci.txt
```

### OpenAPI contract, CLI, and Terraform provider (`terraform-and-openapi` job)

```bash
cargo build --locked --bin unbak --bin unbak-server

# Verify zero OpenAPI drift against committed specs
./target/debug/unbak openapi --output /tmp/openapi.generated.json
diff -u docs/api/openapi.json /tmp/openapi.generated.json
diff -u ui/src/api/openapi.json /tmp/openapi.generated.json

# Go format, vet, and unit/contract tests
(cd terraform-provider-unbak && unformatted="$(gofmt -l .)" && test -z "$unformatted" && go vet ./... && go test -v -count=1 ./...)
```

To run the live CLI and Terraform provider acceptance tests against a local `unbak-server` (mirroring the `terraform-and-openapi` job; kept out of `pre-push` because they require a running server):

```bash
# Start a local unbak-server with throwaway admin and approver password files
./target/debug/unbak-server \
  --bind 127.0.0.1:18089 \
  --bootstrap-admin-user ci_admin \
  --bootstrap-admin-password-file /tmp/admin.pw \
  --bootstrap-approver-user ci_approver \
  --bootstrap-approver-password-file /tmp/approver.pw

# In another terminal, mint admin and approver PATs via unbak CLI and run TestAcc
./target/debug/unbak --config /tmp/admin.toml auth login \
  --server http://127.0.0.1:18089 --username ci_admin --password-file /tmp/admin.pw
./target/debug/unbak --config /tmp/admin.toml --json auth token create \
  --name ci-tf-admin --output-file /tmp/admin.pat
./target/debug/unbak --config /tmp/approver.toml auth login \
  --server http://127.0.0.1:18089 --username ci_approver --password-file /tmp/approver.pw
./target/debug/unbak --config /tmp/approver.toml --json auth token create \
  --name ci-tf-approver --output-file /tmp/approver.pat

UNBAK_SERVER_URL="http://127.0.0.1:18089" UNBAK_TOKEN="$(tr -d '\r\n' < /tmp/admin.pat)" \
  ./target/debug/unbak --json system status

(cd terraform-provider-unbak && \
  UNBAK_ACC_SERVER_URL="http://127.0.0.1:18089" \
  UNBAK_ACC_TOKEN="$(tr -d '\r\n' < /tmp/admin.pat)" \
  UNBAK_ACC_APPROVER_TOKEN="$(tr -d '\r\n' < /tmp/approver.pat)" \
  go test -v -count=1 -run TestAcc ./internal/provider/...)
```

### Integration smoke, benchmarks, commits & PR titles

- Docker-backed tests are `#[ignore]` and named `smoke_*` when quick:
  `cargo test -p sink-clickhouse -p unbak-testkit -p unbak-worker --all-features --locked -- --ignored smoke_`
- Performance benchmarks and wall-clock p95/speedup/relative-timing assertions belong in `crates/<crate>/benches/` as `[[bench]]` targets (`harness = false`), not in `#[test]` / `#[tokio::test]` or `#[ignore]` tests (enforced by `python3 .github/scripts/check_ignored_tests.py` and executed in release mode by Nightly `benchmarks`):
  `cargo bench --workspace --benches --all-features --locked`
- PR titles must follow [Conventional Commits](https://www.conventionalcommits.org/) (checked by CI).
- Sign off every commit (`git commit -s`, DCO).
