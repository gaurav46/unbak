# CI and repository settings

## Workflows

| Workflow | Trigger | What it does | Active now? |
|---|---|---|---|
| `ci.yml` · **detect** | PR, push to `main`, merge queue | Checks out with `fetch-depth: 0` and runs `.github/scripts/detect_changed_scopes.py` (reusing `.github/scripts/detect_fuzz_targets.py` for `Cargo.toml` and `fuzz/Cargo.toml`): on `pull_request` events it classifies changed paths via `git diff --name-only "$BASE_SHA...$HEAD_SHA"` (falling back conservatively to all present scopes on missing or leading-`-` SHAs, `git` errors, unmatched paths, or edits to `ci.yml`, `codeql.yml`, `detect_changed_scopes.py`, or `detect_fuzz_targets.py`), while on `push` to `main`, `merge_group`, `schedule`, and `workflow_dispatch` it enables every scope whose manifest exists on disk; skips `.github/scripts/select_runner.py` when `rust` is `false` (emitting `"ubuntu-latest"` and `use_self_hosted=false`) so non-Rust (including UI-only and fuzz-only) PRs do not contend for `GPXMacbookProMax` | Yes |
| `ci.yml` · **rust** & **rust-gate** | same | Runs when `rust` or `fuzz` is enabled (`rust == 'true' \|\| fuzz == 'true'`): runs `Prepend rustup shims to PATH` (prepending `${CARGO_HOME:-$HOME/.cargo}/bin` to `$GITHUB_PATH`) before `dtolnay/rust-toolchain` and `Verify active rustc version` (checking `rustc --version` against `rust-toolchain.toml`) after it, then runs root workspace checks (`cargo fmt --check`, default-feature binary compilation `cargo check --locked --bin unbak --bin unbak-server --bin unbak-worker`, `clippy -D warnings`, `check_ignored_tests.py`, `cargo test`, `cargo doc -D warnings`) when `rust == 'true'` and `fuzz/` `fmt`/`clippy -D warnings` when `fuzz == 'true'` (all `--locked`, pinned to Rust `1.100.1`; fuzz-only PRs run `fuzz/` `fmt` and `clippy` on `ubuntu-latest` while skipping root workspace checks), aggregated by the `if: always() && !cancelled()` pass-through `Rust · fmt, clippy, test, doc` (`rust-gate`) check (which skips only when both `rust` and `fuzz` are `false`) | Yes |
| `ci.yml` · **integration-smoke** | same | Runs in parallel with **rust** after `detect`; executes Docker-backed `#[ignore]` tests named `smoke_*` scoped to the `smoke_`-bearing crates (`-p sink-clickhouse -p unbak-testkit -p unbak-worker`, verified by `check_ignored_tests.py`); uses the shared `rust-workspace` `Swatinem/rust-cache` with `save-if: ${{ needs.detect.outputs.use_self_hosted == 'true' && github.event_name == 'push' && github.ref == 'refs/heads/main' }}` (reading the warm `main` cache on PRs, refreshing the Linux x64 cache on `main` pushes when **rust** runs on macOS, and restoring read-only when **rust** runs on `ubuntu-latest`) and caches `~/.cache/unbak-testdata/p0` keyed on `testdata/factory/**` | Yes |
| `ci.yml` · **deny** & **deny-gate** | same | Runs when `rust` or `fuzz` is enabled (`rust == 'true' \|\| fuzz == 'true'`) on `ubuntu-latest`: `cargo-deny` for root (`rust == 'true'`) and `fuzz/` (`fuzz == 'true'`, so fuzz-only PRs check `fuzz/Cargo.toml` while skipping root workspace checks) — licence allow-list (no GPL/AGPL), RustSec advisories, banned crates (`openssl`), crates.io only — aggregated by the `if: always() && !cancelled()` pass-through `cargo-deny · licences, advisories, bans, sources` (`deny-gate`) check (which skips only when both `rust` and `fuzz` are `false`) | Yes |
| `ci.yml` · **fuzz-smoke-target** & **fuzz-smoke** | same | Invokes `.github/actions/run-fuzz-target/action.yml` for each discovered `cargo-fuzz` target in a parallel `fail-fast: false` matrix for 60 s (`--target x86_64-unknown-linux-gnu`) using the pinned dated nightly toolchain (`nightly-2026-12-24`), uploading crash inputs per target as `fuzz-artifacts-<target>` (14-day retention), aggregated by the stable `Fuzz smoke (60 s per target)` summary check | Yes |
| `ci.yml` · **ui-checks**, **ui-unit**, **ui-e2e** & **ui** | same | Runs **ui-checks** (`npm ci`, `npm run gen:api:check`, `npm run format:check`, `npm run lint`, `npm run check:unused`, `npm run typecheck`, `npm run build`), **ui-unit** (4-shard `fail-fast: false` matrix running `npm ci` and `npm test -- --shard=${{ matrix.shard }}/4 --maxWorkers=2` across the `node` and `jsdom` Vitest projects), and **ui-e2e** (`npm ci`, cached Playwright Chromium install, `npm run test:e2e` with 2 CI workers, uploading `playwright-report` on failure with 14-day retention) in parallel, aggregated by the stable `UI · lint, typecheck, test, build, e2e` summary check | Yes |
| `ci.yml` · **docs** & **docs-gate** | same | Deck HTML matches `docs/deck/source/`; doc-sync contracts pass (`python3 .github/scripts/check_doc_sync.py`); relative Markdown links resolve (lychee, offline), aggregated by the `if: always() && !cancelled()` pass-through `Docs · deck up to date, links` (`docs-gate`) check | Yes |
| `ci.yml` · **helm** | same | `deploy/helm/verify_render.py`: render/CLI contract checks, `NetworkPolicy` rendering, fail-closed guards, and `helm lint` for both opt-out and default-enabled configurations | Yes |
| `ci.yml` · **workflows** | same | Verifies every job in `.github/workflows/*.yml` declares a positive integer `timeout-minutes`, every external `uses:` action in `.github/workflows/*.yml` and `.github/actions/*` is pinned to a 40-character commit SHA, every external container image in `Dockerfile`, `Dockerfile.release`, and `deploy/docker-compose.yml` is pinned to a `@sha256:` digest, Rust toolchain versions across `Cargo.toml`, `Dockerfile`, `deploy/docker-compose.yml`, and non-nightly steps in `.github/workflows/*.yml` and `.github/actions/*` match `rust-toolchain.toml` while nightly steps and `cargo +nightly-YYYY-MM-DD` invocations across `.github/workflows/*.yml` and `.github/actions/*` share one exact dated `nightly-YYYY-MM-DD` pin (rejecting bare `nightly`, plus exact `X.Y.Z` pins on `mlugg/setup-zig` steps, exact `<tool>@X.Y.Z` pins on `taiki-e/install-action` steps, and all `migrations/*.up.sql` files mounted in Compose), `.github/scripts/check_toolchain_sync.py` enforces both `jobs.rust` guardrails in `.github/workflows/ci.yml` (verifying that `Prepend rustup shims to PATH` and `Verify active rustc version` exist and stay ordered before and after `dtolnay/rust-toolchain`, respectively), release manifest versions (`Cargo.toml` `[workspace.package].version` and internal `crates/` `[workspace.dependencies]` pins, `deploy/helm/unbak/Chart.yaml`, `ui/package.json`, `ui/package-lock.json`) stay consistent, `#[ignore]` tests are reserved for Docker/factory integration rather than manual benchmarks and non-ignored `#[test]`/`#[tokio::test]` functions do not embed benchmark names or wall-clock p95/speedup/relative-timing assertions (benchmarks belong in `crates/<crate>/benches/` as `[[bench]]` targets with `harness = false`), `.github/required-checks.yml` matches workflow job names via `.github/scripts/check_branch_protection.py`, and `.github/scripts` unit tests (`test_*.py`) pass | Yes |
| `ci.yml` · **compose** | same | Validates `deploy/docker-compose.yml` across all profiles (`--profile app --profile ui config --quiet`), starts the default infrastructure services (`postgres`, `clickhouse`, `minio`) until healthy within 120 s (applying all SQL init migrations), runs `python3 .github/scripts/verify_migrations_roundtrip.py` (reverse `.down.sql` rollback, empty catalog check, forward `.up.sql` re-apply, and `pg_dump --schema-only` parity check), and dumps logs on failure before tearing down volumes | Yes |
| `ci.yml` · **deploy-scripts** | same | Runs Python unit tests under `deploy/dev/` (`python3 -m unittest discover -s deploy/dev -p 'test_*.py' -v`) | Yes |
| `ci.yml` · **python-sdk** | same | Runs on `ubuntu-latest` (`15`-minute timeout) when `needs.detect.outputs.python_sdk == 'true'` (`python/` or `docs/api/openapi.json` changes on PRs, or all non-PR events) with Python `3.14` (`actions/setup-python` with `cache: pip` keyed on `python/requirements-ci.txt`): creates `.venv-python-sdk`, installs hash-pinned dependencies via `.venv-python-sdk/bin/pip install --require-hashes --no-deps -r python/requirements-ci.txt`, builds and installs `./python/unbak-sdk`, `./python/apache-airflow-providers-unbak`, and `./python/dagster-unbak` offline via `.venv-python-sdk/bin/pip install --no-deps --no-build-isolation`, then runs `pytest -v` (SDK, orchestrator, and OpenAPI contract tests), `ruff format --check .`, and `ruff check .` under `python/` | Yes |
| `ci.yml` · **terraform-and-openapi** | same | Runs on `ubuntu-latest` (`25`-minute timeout) when `needs.detect.outputs.rust == 'true' || needs.detect.outputs.openapi == 'true' || needs.detect.outputs.go == 'true'`: builds `unbak` and `unbak-server` (`cargo build --locked --bin unbak --bin unbak-server`), verifies zero OpenAPI drift (`diff -u` against `docs/api/openapi.json` and `ui/src/api/openapi.json`), verifies Go formatting (`gofmt -l .` exits 0 with empty output) and runs `go vet ./...` and `go test -v -count=1 ./...` in `terraform-provider-unbak/`, and executes live `unbak` CLI (`auth login`, `auth token create`, `system status`) and Terraform provider acceptance tests (`go test -v -count=1 -run TestAcc ./internal/provider/...`) against a local `unbak-server` | Yes |
| `ci.yml` · **containers** | same | Builds both `Dockerfile` targets (`unbak-server`, `unbak-worker`) sequentially in one `Containers · build` job on a shared BuildKit daemon (compiling both binaries once in the unified `builder` stage branched from `cacher` with `--locked`, without pushing, and removing `/src/target` in the same layer after stripping `/out/*`); both `unbak-server` and `unbak-worker` restore the single `ci-containers-builder` BuildKit GHA cache scope on all events, while only `unbak-server` exports `cache-to` (`mode=max`) on `main` pushes so `unbak-worker` reuses the cached `builder` stage (remote or local) without a second cache export | Yes |
| `ci.yml` · **ci-required** | same | Unified `if: always() && !cancelled()` pass-through aggregator (`CI · required`) on `ubuntu-latest` (`5`-minute timeout, no checkout) covering `detect`, the five existing gates (`rust-gate`, `deny-gate`, `fuzz-smoke`, `ui`, `docs-gate`), the seven path-filtered jobs (`integration-smoke`, `helm`, `workflows`, `compose`, `deploy-scripts`, `terraform-and-openapi`, `containers`), and `python-sdk`; stays green when disabled scopes skip and fails with a per-job summary if `detect` fails, any dependency fails/cancels, or an enabled scope skips | Yes |
| `pr-title.yml` · **pr-title** | PR (open, edit, reopen, sync), merge queue | PR title follows Conventional Commits (it becomes the squash commit) | Yes |
| `ci.yml` · **dco** | PR | Every non-bot commit has `Signed-off-by` | When `ENFORCE_DCO=true` |
| `ci.yml` · **internal-terms** | PR from this repo, push, merge queue, manual | Runs `.github/scripts/check_internal_terms.py`: fails if any tracked file or commit message matches the secret pattern (printing matching file names only), fails closed on invalid regexes or `git`/`grep` errors, and skips when `INTERNAL_TERMS_REGEX` is unset | When the secret is set |
| `release.yml` | `v*` tag, manual dry-run | Validates manifest versions in `prepare`, builds release binaries (`cargo-zigbuild` with glibc `2.36` ceiling for Linux `x86_64`/`aarch64`, `cargo-zigbuild` for Windows, native `cargo build` for macOS), cross-target Rust CycloneDX SBOMs (`cargo-cyclonedx --target all`), and the validated `unbak-<version>.tgz` Helm chart archive (`package-helm`) in parallel, packages the pre-built Linux `amd64`/`arm64` binaries into read-only multi-arch OCI container archives + per-architecture (`linux/amd64`, `linux/arm64`) SPDX SBOMs (`syft`) via `Dockerfile.release` without QEMU (`build-containers`), gates GHCR container (`publish-containers`) and OCI Helm chart (`publish-helm-oci`) promotion behind all builds, and publishes flat release archives + `unbak-<version>.tgz` + all seven SBOMs with unified `SHA256SUMS`, keyless `cosign` signatures, and SLSA provenance | Yes |
| `nightly.yml` | daily, manual | Discovers components and fuzz targets via `.github/scripts/detect_fuzz_targets.py`, then runs new advisories (root and `fuzz/`), the full Docker integration and factory matrix (caching `~/.cache/unbak-testdata/p0` keyed on `testdata/factory/**` with a separate `--release` Rust cache), workspace release benchmarks (`benchmarks` job running `cargo bench --workspace --benches --all-features --locked` with a `nightly-benchmarks` Rust cache), a parallel `fail-fast: false` 10-minute fuzz campaign per discovered target via `.github/actions/run-fuzz-target/action.yml` (`--target x86_64-unknown-linux-gnu`) using the same pinned dated nightly toolchain (`nightly-2026-12-24`) as `ci.yml` (uploading crash inputs as `fuzz-crashes-<target>` with 30-day retention), and a read-only `branch-protection-drift` check (`python3 .github/scripts/check_branch_protection.py --check-live`) comparing live `main` branch protection and rulesets against `.github/required-checks.yml` using `RUNNER_CHECK_TOKEN` (skipping cleanly with a notice when unset) | Yes |
| `cache-prune.yml` | every 6 h, manual, after `CI` push on `main` | Runs `.github/scripts/prune_main_caches.py` with job-scoped `actions: write` and `pull-requests: read` permissions to delete all caches for verified closed/merged pull requests (`refs/pull/<N>/merge`) and superseded `refs/heads/main` caches (retaining newest 2 `v0-rust-rust-workspace-*`, newest 2 `v0-rust-integration-full-*`, newest 2 `v0-rust-nightly-benchmarks-*`, newest 2 `v0-rust-fuzz-*`, newest 2 `codeql-overlay-base-database-*`, newest 2 `setup-go-*` per `setup-go-<os>-<arch>-` prefix, newest 2 `setup-python-*`, newest 2 `node-cache-Linux-x64-npm-*`, latest `index-ci-containers-builder` revision, and `buildkit-blob-1-*` blobs accessed during or after the latest successful `main` container build) while protecting other Nightly, Playwright, and `unbak-testdata-p0` caches and unmanaged keys; emits `::warning::` on PR state lookup failures (keeping those caches) and HTTP 404 delete responses, and `::error::` with exit code 1 on non-404 HTTP, `URLError`, and `TimeoutError` delete failures | Yes |
| `codeql.yml` | PR, push, merge queue, weekly | CodeQL for workflows (`actions`), Rust (`rust` and `fuzz`), TypeScript (`ui`), Python (`python`), and Go (`go`), scoped to changed paths on PRs via `.github/scripts/detect_changed_scopes.py` and full-suite on `push`, `merge_group`, `schedule`, and `workflow_dispatch`, aggregated behind the `if: always() && !cancelled() && vars.ENABLE_CODE_SCANNING == 'true'` pass-through `codeql-required` (`CodeQL · required`) check (`5`-minute timeout, no checkout) | When `ENABLE_CODE_SCANNING=true` |
| `scorecard.yml` | push, weekly | OpenSSF Scorecard supply-chain checks, published to the Security tab with `fail_on_publish_error: true` and `if: always()` upload steps (`actions/upload-artifact` and `github/codeql-action/upload-sarif`) | When `ENABLE_CODE_SCANNING=true` |
| `dependency-review.yml` | PR | Blocks new vulnerable (≥ moderate) or non-allow-listed-licence dependencies; allow-lists Python CI transitive licences (`BSD-2-Clause-Views`, `Unlicense`, `Python-2.0.1`, `PSF-2.0`) and scope-exempts CI-only `pkg:pypi/text-unidecode@1.3` (`allow-dependencies-licenses`) | When `ENABLE_CODE_SCANNING=true` |
| `dependabot.yml` | weekly | Grouped updates for Cargo (`/` and `/fuzz`), npm (`/ui`), GitHub Actions, Docker (`/` covering `Dockerfile` and `Dockerfile.release`), and Docker Compose (`/deploy`); ignores `rust` container image bumps so toolchain upgrades happen atomically with `rust-toolchain.toml` and workflows | Yes |

**SHA-256 repository.** This repository uses SHA-256 object IDs. Every workflow sets
`GIT_DEFAULT_HASH: sha256` so that `actions/checkout`'s `git init` can fetch 64-character commit
IDs (`scorecard.yml` scopes `GIT_DEFAULT_HASH: sha256` to the `actions/checkout` step because
OpenSSF Scorecard rejects workflow-level and job-level `env` and `defaults` blocks when
`publish_results: true` is set). Keep it in any new workflow, or checkout fails with "couldn't
find remote ref".

**Job timeouts.** Every job across `.github/workflows/*.yml` must declare an explicit positive
integer `timeout-minutes` so hung steps cannot stall runners for GitHub's 360-minute default
(PR jobs are capped at 5–30 minutes; `ui/playwright.config.ts` also sets a 10-minute CI
`globalTimeout` inside the 15-minute `ui-e2e` job so `playwright-report/` still uploads on hangs).
Verify locally before pushing:

```bash
python3 .github/scripts/check_workflow_timeouts.py
python3 .github/scripts/check_workflow_pins.py
python3 .github/scripts/check_container_pins.py
```

**Action SHA pinning.** Every external `uses:` reference across `.github/workflows/*.yml` and
`.github/actions/*` (local composite `action.yml`/`action.yaml` definitions) is pinned to a full
40-character lowercase commit SHA with a trailing version comment (for example, `# v7.0.1`) so
upstream tag retargeting cannot inject code into CI or release runners while Dependabot continues
to open weekly SHA update PRs.

**Container image digest pinning.** Every external image reference in `Dockerfile` (including
`# syntax=`, `ARG`-backed `FROM` defaults, and runtime stages), `Dockerfile.release` (`# syntax=`
and distroless runtime stages), and `deploy/docker-compose.yml` is pinned to both a tag and a
multi-arch (`linux/amd64` + `linux/arm64`) `@sha256:` manifest list digest so builds are
reproducible and immune to upstream tag drift while Dependabot updates tags and digests weekly.

All workflows default to top-level `permissions: contents: read` (granting narrower job-level
permissions only where needed, such as SARIF upload in `scorecard.yml` and `codeql.yml` or
publishing in `release.yml`), check out with `persist-credentials: false`, and pass untrusted
values (PR titles, SHAs) through `env`, never interpolated into scripts.

**Pull request path scoping.** Both `.github/workflows/ci.yml` and `.github/workflows/codeql.yml`
run `.github/scripts/detect_changed_scopes.py` (Python 3 stdlib only, reusing
`.github/scripts/detect_fuzz_targets.py`) in `jobs.detect` with `fetch-depth: 0`:

- On `push` to `main`, `merge_group`, `schedule`, and `workflow_dispatch`, every scope whose
  manifest exists on disk is enabled (`rust`, `fuzz`, `ui`, `docs`, `openapi`, `helm`, `workflows`,
  `compose`, `deploy_scripts`, `python_sdk`, `containers`, `actions`, `python`, `go`) so merges and
  scheduled runs keep full coverage.
- On `pull_request` events, the script diffs `$BASE_SHA...$HEAD_SHA` with `GIT_DEFAULT_HASH=sha256`
  and maps changed paths using the boundary rules from `.githooks/pre-push` and the doc-sync inputs
  from `.githooks/pre-commit` (plus the dedicated `openapi` scope for `docs/api/openapi.json` and
  `ui/src/api/openapi.json`). Missing or leading-`-` SHAs, `git` errors, unmatched paths, or edits
  to `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`,
  `.github/scripts/detect_changed_scopes.py`, or `.github/scripts/detect_fuzz_targets.py` fall back
  conservatively to all present scopes.
- Required branch-protection checks stay green on skipped PR runs through the unified
  `if: always() && !cancelled()` pass-through aggregator `ci-required` (`CI · required`), which
  aggregates `detect`, the five existing scope pass-through gates (`rust-gate`, `deny-gate`,
  `docs-gate`, `fuzz-smoke`, `ui`, kept intact during rollout), and all path-filtered jobs
  (`integration-smoke`, `helm`, `workflows`, `compose`, `deploy-scripts`, `python-sdk`,
  `terraform-and-openapi`, `containers`). Fuzz-only pull requests (`fuzz=true`, `rust=false`) run
  fuzz `fmt`, `clippy`, and `cargo-deny` through `rust` and `deny` on `ubuntu-latest` while
  skipping root workspace checks (and `rust-gate` / `deny-gate` require those jobs to succeed
  whenever either `rust` or `fuzz` is `true`). `python-sdk` runs when
  `needs.detect.outputs.python_sdk == 'true'`, and `terraform-and-openapi` runs when
  `needs.detect.outputs.rust == 'true' || needs.detect.outputs.openapi == 'true' || needs.detect.outputs.go == 'true'`.
  `dco` and `internal-terms` remain independent of `ci-required` because `dco` is toggled by
  `vars.ENFORCE_DCO` and `internal-terms` skips on fork pull requests.
- Verify the classifier locally against a branch diff:

  ```bash
  python3 .github/scripts/detect_changed_scopes.py --event-name pull_request --base-sha main --head-sha HEAD
  ```

**Self-hosted runner routing and fallback.** The `detect` job always runs on `ubuntu-latest`. When
`rust` is `false` (for example on a UI-only or docs-only PR), `detect` skips
`.github/scripts/select_runner.py` and emits `"ubuntu-latest"` with `use_self_hosted=false` so
non-Rust PRs never query the runners API or contend for `GPXMacbookProMax`. Otherwise it invokes
`.github/scripts/select_runner.py` to check whether the `GPXMacbookProMax` macOS ARM64
self-hosted runner is `online` and not `busy` (for trusted non-fork events only). It fails open to
`"ubuntu-latest"` (with `use_self_hosted=false`) whenever the event is a fork PR,
`RUNNER_CHECK_TOKEN` is unset, the runner is offline or busy, or the GitHub API request fails — so
CI never hangs waiting for an unavailable runner.

- **Dynamic (`GPXMacbookProMax` when available, else `ubuntu-latest`)**: `rust` only. Routing only
  `rust` to the single-slot macOS runner lets it start immediately after `detect` without queuing
  behind `ui` or lightweight checks and avoids mutating host Python packages.
- **Always `ubuntu-latest`**: `detect` (performs scope detection and runner selection), `rust-gate`,
  `deny-gate`, `docs-gate`, `ui-checks`, `ui-unit`, `ui-e2e`, `ui`, `helm`, `workflows`,
  `deploy-scripts`, `python-sdk`, `terraform-and-openapi`, `ci-required`, `dco`, `internal-terms`,
  `docs` (`lycheeverse/lychee-action` downloads a Linux binary and uses GNU `install` flags), `deny`
  (`EmbarkStudios/cargo-deny-action` is a Linux-only Docker container action), `fuzz-smoke-target`
  (`--target x86_64-unknown-linux-gnu`), `fuzz-smoke`, `integration-smoke`, `compose`, and
  `containers` (Docker-backed jobs).
- **Rust and BuildKit cache behavior**: `integration-smoke` starts in parallel with `rust`
  immediately after `detect` (`needs: detect`). CI writes Rust (`rust`, `integration-smoke`,
  `fuzz-smoke-target`) and BuildKit (`containers`) caches only on `push` events to
  `refs/heads/main`, while pull requests restore warm `main` caches without writing branch-scoped
  entries (keeping repository cache usage safely below the 10 GiB quota so daily Nightly caches
  survive beyond 24 hours). Specifically, `rust` guards `Swatinem/rust-cache` with
  `if: needs.detect.outputs.use_self_hosted != 'true'` and
  `save-if: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}`, so
  `GPXMacbookProMax` skips remote cache steps while `ubuntu-latest` fallback runs restore warm
  `main` caches and refresh the Linux x64 `rust-workspace` cache on `main` pushes. Because
  `Swatinem/rust-cache` embeds runner OS and architecture in cache keys and macOS `rust` builds
  skip remote caching, `integration-smoke` sets
  `save-if: ${{ needs.detect.outputs.use_self_hosted == 'true' && github.event_name == 'push' && github.ref == 'refs/heads/main' }}`
  so the two parallel jobs remain mutually exclusive cache writers across both runner modes
  (refreshing the Linux x64 cache on `main` pushes when `rust` runs on macOS, and restoring
  read-only with `save-if: false` when `rust` runs on `ubuntu-latest`). `fuzz-smoke-target`
  likewise passes `cache-save-if: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}`
  to `./.github/actions/run-fuzz-target` (which forwards it to `Swatinem/rust-cache`'s `save-if`).
  In `Dockerfile`, `unbak-server` and `unbak-worker` share a single `cacher` stage
  (`cargo chef cook --release --locked` for both binaries from `recipe.json`) and a unified
  `builder` stage (`cargo build --release --locked` for both binaries), which
  removes `/src/target` in the same `RUN` layer after copying and stripping `/out/unbak-server`
  and `/out/unbak-worker` so `mode=max` exports only minimal deltas.
  `containers` runs both `unbak-server` and `unbak-worker` sequentially inside a single
  `Containers · build` job on one BuildKit daemon so the shared `cacher` and `builder` stages
  compile once per run. Both `Build unbak-server container` and `Build unbak-worker container`
  restore from the single BuildKit cache scope (`cache-from: type=gha,scope=ci-containers-builder`)
  on all events, while only `Build unbak-server container` exports
  `cache-to: type=gha,mode=max,scope=ci-containers-builder` on `push` to `refs/heads/main`.
  This lets `Build unbak-worker container` resolve the cached `builder` stage from either the
  remote GHA cache (when `unbak-server` hits remote cache) or the local BuildKit daemon (when
  `unbak-server` compiles locally) without a second `mode=max` export.
- **Main and closed-PR cache pruning (`cache-prune.yml`)**: Runs every 6 hours, on manual `workflow_dispatch`
  (with an optional `dry_run` input), and after completed (`success` or `failure`) `push` runs of
  `CI` on `main` (never on pull requests). Top-level permissions remain `contents: read`, with `actions: write` and
  `pull-requests: read` scoped to the `prune-main-caches` job. `.github/scripts/prune_main_caches.py`
  prunes all caches on verified closed/merged pull request refs (`refs/pull/<N>/merge`, querying
  `GET /repos/{repo}/pulls/{number}` for each unique PR number and keeping caches with a `::warning::`
  if the lookup fails; enabled by default and toggleable via `--no-prune-closed-pr-caches`) while
  keeping caches for open pull requests and other non-target refs. On `refs/heads/main`, it keeps the
  newest 2 `v0-rust-rust-workspace-*` entries, the newest 2 `v0-rust-integration-full-*` entries
  (bounding nightly `integration-full` caches while keeping a warm fallback when
  `cache-on-failure: true` saves a failed run's cache), the newest 2 `v0-rust-nightly-benchmarks-*`
  entries (bounding nightly `benchmarks` caches while keeping a warm fallback when
  `cache-on-failure: true` saves a failed run's cache), the newest 2 `v0-rust-fuzz-*` entries
  (bounding storage after intentional dated nightly bumps or `fuzz/Cargo.lock` updates), the newest 2
  `codeql-overlay-base-database-*` entries, the newest 2 `setup-go-*` entries per
  `setup-go-<os>-<arch>-` prefix (configurable via `--go-keep`), the newest 2 `setup-python-*`
  entries (configurable via `--pip-keep`), the newest 2 `node-cache-Linux-x64-npm-*` entries
  (configurable via `--npm-keep`), the latest revision of the active CI BuildKit index
  (`index-ci-containers-builder`, deleting older revisions and removing retired `index-ci-containers`,
  `index-ci-unbak-server`, and `index-ci-unbak-worker` entries only after the active index exists),
  and any `buildkit-blob-1-*` blob accessed or created during or after the latest successful `main`
  container build (skipping blob pruning if the active index or the build cutoff timestamp is
  missing). Other long-lived caches (`nightly`, `playwright`, and `unbak-testdata-p0`) and all
  unmanaged keys (including other `node-cache-*` keys) on `refs/heads/main` are explicitly protected
  from deletion. When deleting entries, `prune_main_caches.py` emits `::warning::` on HTTP 404 delete
  responses (already deleted), but emits `::error::` and exits with code 1 on non-404 HTTP,
  `URLError`, and `TimeoutError` failures.
- **Security on a public repo**: `select_runner.py` always routes fork PRs to `ubuntu-latest` and
  `ci.yml` withholds `RUNNER_CHECK_TOKEN` from them, but a fork PR can edit workflow files itself.
  Keep **Require approval for all outside collaborators** enabled under **Settings → Actions →
  General → Fork pull request workflows**.

**Rustup `PATH` and active `rustc` guardrails.** In `.github/workflows/ci.yml`, `jobs.rust`
prepends `${CARGO_HOME:-$HOME/.cargo}/bin` to `$GITHUB_PATH` (`Prepend rustup shims to PATH`)
before `dtolnay/rust-toolchain` so rustup shims resolve before host binaries on both
`GPXMacbookProMax` and `ubuntu-latest`. Immediately after `dtolnay/rust-toolchain`,
`Verify active rustc version` checks `rustc --version` against `[toolchain].channel` in
`rust-toolchain.toml` so any toolchain mismatch fails fast before running workspace checks.
`.github/scripts/check_toolchain_sync.py` (run in `jobs.workflows`) enforces that both steps exist
and stay ordered around `dtolnay/rust-toolchain`.

## Pre-PR verification commands

These are the exact commands enforced by `.github/workflows/ci.yml`. Run the sections relevant to
your change before pushing a branch or opening a pull request.

### Rust (`rust` and `deny` jobs)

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

`ui-unit` runs in CI as a 4-way `fail-fast: false` matrix (`npm test -- --shard=<1..4>/4 --maxWorkers=2`) across the `node` and `jsdom` Vitest projects in `ui/vitest.config.ts`; locally, `npm test` runs both projects together:

```bash
cd ui
npm ci
npm run gen:api:check
npm run format:check
npm run lint
npm run check:unused
npm run typecheck
npm test
npm run build
npx playwright install --with-deps chromium   # once per machine
npm run test:e2e
```

### Helm (`helm` job)

```bash
python3 deploy/helm/verify_render.py
```

### Workflows (`workflows` job)

```bash
python3 .github/scripts/check_workflow_timeouts.py
python3 .github/scripts/check_workflow_pins.py
python3 .github/scripts/check_container_pins.py
python3 .github/scripts/check_toolchain_sync.py
python3 .github/scripts/check_release_version.py
python3 .github/scripts/check_ignored_tests.py
python3 .github/scripts/check_branch_protection.py
python3 -m unittest discover -s .github/scripts -p 'test_*.py' -v
```

### Compose (`compose` job)

```bash
docker compose -f deploy/docker-compose.yml --profile app --profile ui config --quiet
docker compose -f deploy/docker-compose.yml up -d --wait --wait-timeout 120
python3 .github/scripts/verify_migrations_roundtrip.py
docker compose -f deploy/docker-compose.yml down -v
```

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

Contributors on macOS or other non-Linux hosts cannot install the Linux-targeted `x86_64-manylinux_2_17` wheels from `python/requirements-ci.txt` directly; use the editable local setup in [python/README.md](../python/README.md) instead.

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

To run the live CLI and Terraform provider acceptance tests against a local `unbak-server` (mirroring the `terraform-and-openapi` job):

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
./target/debug/unbak --config /tmp/approver.toml auth token create \
  --name ci-tf-approver --output-file /tmp/approver.pat

UNBAK_SERVER_URL="http://127.0.0.1:18089" UNBAK_TOKEN="$(tr -d '\r\n' < /tmp/admin.pat)" \
  ./target/debug/unbak --json system status

(cd terraform-provider-unbak && \
  UNBAK_ACC_SERVER_URL="http://127.0.0.1:18089" \
  UNBAK_ACC_TOKEN="$(tr -d '\r\n' < /tmp/admin.pat)" \
  UNBAK_ACC_APPROVER_TOKEN="$(tr -d '\r\n' < /tmp/approver.pat)" \
  go test -v -count=1 -run TestAcc ./internal/provider/...)
```

### Docs and deck (`docs` job)

```bash
python3 docs/deck/build.py
git diff --exit-code -- docs/deck/unbak-plan.html
python3 .github/scripts/check_doc_sync.py
lychee --offline --no-progress './**/*.md'
```

### Docker-backed smoke tests, release benchmarks, and container builds (`integration-smoke`, nightly `benchmarks`, and `containers` jobs)

```bash
cargo test -p sink-clickhouse -p unbak-testkit -p unbak-worker --all-features --locked -- --ignored smoke_
cargo bench --workspace --benches --all-features --locked
```

See [Release workflow and local container builds](#release-workflow-and-local-container-builds)
below for the local `docker build` commands for `unbak-server` and `unbak-worker`.

## One-time repository settings

Do these in **Settings** on GitHub (or apply required status checks via the operator command below);
live repository settings cannot be mutated by automated workflows.

1. **Branch protection / ruleset for `main`**: require a pull request, 1 approval (2 for CODEOWNERS
   paths), "Require review from Code Owners", dismiss stale approvals, require conversation
   resolution, squash merge only, linear history, block force pushes and deletion.
   **Required status checks** (declared authoritatively in `.github/required-checks.yml`, all from
   GitHub Actions `app_id: 15368`):
   - `CI · required` (`.github/workflows/ci.yml`, job `ci-required` — the single unified CI check
     covering `detect`, all five scope gates, all seven path-filtered jobs, and `python-sdk`)
   - `PR title · Conventional Commits` (`.github/workflows/pr-title.yml`, job `pr-title`)
   - `No internal names` (`.github/workflows/ci.yml`, job `internal-terms`)
   - Optionally `CodeQL · required` (`.github/workflows/codeql.yml`, job `codeql-required`, covering
     `detect` and all five language jobs) when `ENABLE_CODE_SCANNING=true`, and `DCO sign-off`
     when `ENFORCE_DCO=true`.

   Do **not** keep legacy redundant contexts (`Detect components`, `Docs · deck up to date, links`)
   in `main` branch protection — `CI · required` already aggregates both jobs. The five existing
   scope gates (`Rust · fmt, clippy, test, doc`, `cargo-deny · licences, advisories, bans, sources`,
   `Fuzz smoke (60 s per target)`, `UI · lint, typecheck, test, build, e2e`, and
   `Docs · deck up to date, links`) remain intact inside `ci.yml` as inputs to `CI · required`.

   **Validation, drift detection, and human-only apply workflow**:
   - **Static validation** (runs locally and in `ci.yml` `workflows`):
     ```bash
     python3 .github/scripts/check_branch_protection.py
     ```
   - **Read-only live drift check** (runs daily in `nightly.yml` with `RUNNER_CHECK_TOKEN`, exiting
     cleanly with a notice when unset on forks or unconfigured clones):
     ```bash
     RUNNER_CHECK_TOKEN="<read-only-admin-pat>" GITHUB_REPOSITORY="gaurav46/unbak" \
       python3 .github/scripts/check_branch_protection.py --check-live --require-token
     ```
   - **Operator apply mode** (human-only, never run in GitHub Actions; requires a PAT with
     **Administration: Write**; note: `--apply` only PATCHes classic branch protection at
     `branches/{branch}/protection/required_status_checks`, not GitHub Rulesets — update Rulesets
     manually in **Settings → Rules → Rulesets** if `main` is protected by a Ruleset):
     ```bash
     # Preview the exact PATCH payload without modifying GitHub settings
     GITHUB_REPOSITORY="gaurav46/unbak" \
       python3 .github/scripts/check_branch_protection.py --apply --dry-run

     # Apply required status checks to main and immediately re-verify live state
     GH_ADMIN_TOKEN="<admin-write-pat>" GITHUB_REPOSITORY="gaurav46/unbak" \
       python3 .github/scripts/check_branch_protection.py --apply
     ```
2. **Security**: turn on private vulnerability reporting (used by SECURITY.md), Dependabot alerts
   and security updates, and secret scanning with **push protection**. These are free on public
   repositories.
3. **Secret** `INTERNAL_TERMS_REGEX`: an extended regex (case-insensitive) of internal company,
   product, customer and host names that must never appear in the repo. It is stored as a secret so
   the list itself stays private.
   **Secret** `RUNNER_CHECK_TOKEN`: a fine-grained personal access token scoped to this repository
   with **Administration: Read** permission only (the built-in `GITHUB_TOKEN` cannot read
   `/actions/runners`, branch protection, or rulesets). Used both by `select_runner.py` (falling
   back to `ubuntu-latest` when unset) and by Nightly's read-only `branch-protection-drift` check
   (exiting cleanly with a notice when unset). If a second macOS ARM64 runner is ever registered,
   add a custom `GPXMacbookProMax` label to target it specifically (`select_runner.py` forwards all
   labels returned for the matched runner).
4. **Variables**: `ENABLE_CODE_SCANNING=true` once the repo is public (or has GitHub Code
   Security), and `ENFORCE_DCO=true` when external contributions open.
5. **Actions**: allow only GitHub-authored and verified-creator actions plus the ones used here, and
   set the default `GITHUB_TOKEN` to read-only. Require approval to run workflows for all outside
   collaborators (essential while a self-hosted runner is attached to a public repository).
6. **Visibility**: keep the repository public. On a private repository Actions uses the owner's
   metered minutes; once they run out every job fails within seconds with zero steps and the
   annotation "The job was not started because recent account payments have failed or your
   spending limit needs to be increased". That is a billing state, not a workflow bug: check
   **Billing & plans** before debugging the workflows.

## Release workflow and local container builds

`.github/workflows/release.yml` builds and publishes verifiable releases for all three binaries (`unbak`, `unbak-server`, `unbak-worker`), both container images (`ghcr.io/gaurav46/unbak-server`, `ghcr.io/gaurav46/unbak-worker`), and the Helm chart (`oci://ghcr.io/gaurav46/charts/unbak` + `unbak-<version>.tgz`) using a staged promotion pipeline:

- **Concurrency**: Overlapping runs on the same ref serialize via `release-${{ github.event_name }}-${{ github.ref }}`. Manual `workflow_dispatch` dry-runs cancel superseded runs, while `v*` tag releases never cancel mid-publish.
- **Manifest version check (`prepare`)**: Before any build job starts, `prepare` checks out the repository (`persist-credentials: false`) and runs `.github/scripts/check_release_version.py` against `Cargo.toml` (`[workspace.package].version` and internal `crates/` `[workspace.dependencies]` path pins), `deploy/helm/unbak/Chart.yaml` (`version` and `appVersion`), `ui/package.json` (`version`), and `ui/package-lock.json` (`version` and `packages[""].version`). On `v*` tag pushes it validates every manifest against the stripped tag version; on dry-runs (and in `ci.yml`) it runs in consistency mode. Verify locally before tagging a release:

  ```bash
  python3 .github/scripts/check_release_version.py          # consistency mode
  python3 .github/scripts/check_release_version.py 0.1.0    # match a planned release tag
  ```

- **Read-only builds (`build-binaries`, `sbom`, `package-helm`, and `build-containers`)**: Binary archives (cross-compiled with `cargo-zigbuild` and Zig `0.17.0` using a glibc `2.36` target ceiling for Linux `x86_64` and `aarch64` so binaries run cleanly on `gcr.io/distroless/cc-debian12:nonroot`, `cargo-zigbuild` for Windows `x86_64` CLI, and natively compiled on `macos-latest` for macOS `aarch64`), cross-target Rust CycloneDX SBOMs (`cargo-cyclonedx --target all`, covering Linux, macOS, and Windows dependencies from `Cargo.lock`), and the Helm chart archive (`package-helm`, installing Helm `v3.17.2`, running `deploy/helm/verify_render.py` including `helm lint`, packaging `unbak-<version>.tgz` in memory via `helm package --version "$VERSION" --app-version "$VERSION"`, and uploading `helm-chart-unbak`) all build in parallel after `prepare`. Once `build-binaries` finishes, `build-containers` (`needs: [prepare, build-binaries]`, 15-minute timeout, zero QEMU emulation, and zero `release-*` BuildKit GHA caches) downloads the Linux `x86_64` and `aarch64` binary archives for `unbak-server` and `unbak-worker`, strips debug symbols, stages them by `$TARGETOS/$TARGETARCH`, packages them into multi-arch (`linux/amd64`, `linux/arm64`) OCI layout archives via `Dockerfile.release`, and generates separate per-architecture container SPDX SBOMs (`<image>-<version>-linux-<arch>-container.spdx.json`, with `syft` scanning `oci-archive:` for `SYFT_PLATFORM=linux/amd64` and `SYFT_PLATFORM=linux/arm64`). All build jobs run with read-only permissions (`contents: read`) and never push to GHCR.
- **Gated OCI promotion (`publish-containers`, `publish-helm-oci`)**: Both jobs run in parallel only on `v*` tags (`is_release == 'true'`) after `prepare`, `build-binaries`, `sbom`, `build-containers`, and `package-helm` all succeed. `publish-containers` downloads both OCI archives, pushes both multi-arch manifests to `ghcr.io/gaurav46/unbak-{server,worker}` (`<version>` and `sha-<short_sha>`) with `crane`, signs each pushed digest with keyless `cosign`, and attaches SLSA build provenance (`actions/attest-build-provenance`, `push-to-registry: true`). `publish-helm-oci` downloads `helm-chart-unbak`, pushes `unbak-<version>.tgz` to `oci://ghcr.io/gaurav46/charts`, resolves and validates the immutable `sha256` digest, signs `ghcr.io/gaurav46/charts/unbak@<digest>` with keyless `cosign`, and attaches SLSA build provenance (`push-to-registry: true`). If any build, SBOM, or chart validation job fails, zero container images and zero OCI charts are pushed to GHCR.
- **Unified release publishing (`publish-release`)**: Runs only on `v*` tag pushes (`is_release == 'true'`) after `publish-containers` and `publish-helm-oci` succeed. Stages all binary archives (`*.tar.gz`, `*.zip`), the Helm chart archive (`unbak-<version>.tgz`), and all seven SBOM files (`*.cdx.json`, `*-linux-*-container.spdx.json`) flat into `dist/`, generates `dist/SHA256SUMS` covering every binary archive, the Helm chart archive, and all seven SBOMs, signs `dist/SHA256SUMS` with keyless `cosign sign-blob`, attaches SLSA build provenance to every archive, the Helm chart, all seven SBOMs, and `SHA256SUMS`, and publishes the GitHub Release.
- **Dry-runs (`workflow_dispatch`)**: Runs `prepare` (consistency mode), `build-binaries`, `sbom`, `build-containers`, `package-helm` (producing `unbak-0.0.0-dryrun.<sha>.tgz` without modifying `Chart.yaml`), and read-only `bundle-dry-run` (`contents: read`, generating `SHA256SUMS` covering binaries, `unbak-0.0.0-dryrun.<sha>.tgz`, and all seven SBOMs, and uploading `release-dry-run-bundle`) while skipping `publish-containers`, `publish-helm-oci`, and `publish-release` (all of which run only on `v*` tag pushes).

Build and verify the distroless containers locally:

```bash
docker build --target unbak-server -t unbak-server:local .
docker build --target unbak-worker -t unbak-worker:local .

# Verify non-root UID 65532 + read-only rootfs compatibility (matches Helm securityContext):
docker run --rm --user 65532:65532 --read-only --cap-drop ALL \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -p 8080:8080 unbak-server:local --bind=0.0.0.0:8080
```

Verify published release artifacts (download all GitHub Release assets into one directory):

```bash
# Verifies every binary archive (*.tar.gz, *.zip), unbak-<version>.tgz, and all seven SBOMs
sha256sum -c SHA256SUMS

# Verify the keyless cosign signature over SHA256SUMS
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp 'https://github.com/gaurav46/unbak/.github/workflows/release.yml@refs/tags/v.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  SHA256SUMS

# Verify SLSA provenance for binary archives, Helm chart archive, all seven SBOMs, and SHA256SUMS
gh attestation verify unbak-0.1.0-x86_64-unknown-linux-gnu.tar.gz --owner gaurav46
gh attestation verify unbak-0.1.0.tgz --owner gaurav46
gh attestation verify unbak-cli-0.1.0.cdx.json --owner gaurav46
gh attestation verify unbak-server-0.1.0-linux-amd64-container.spdx.json --owner gaurav46
gh attestation verify unbak-server-0.1.0-linux-arm64-container.spdx.json --owner gaurav46
gh attestation verify SHA256SUMS --owner gaurav46

# Verify signed multi-arch container images and their SLSA provenance
cosign verify \
  --certificate-identity-regexp 'https://github.com/gaurav46/unbak/.github/workflows/release.yml@refs/tags/v.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/gaurav46/unbak-server:0.1.0
gh attestation verify oci://ghcr.io/gaurav46/unbak-server:0.1.0 --owner gaurav46

# Verify the signed Helm chart OCI artifact and its SLSA provenance
cosign verify \
  --certificate-identity-regexp 'https://github.com/gaurav46/unbak/.github/workflows/release.yml@refs/tags/v.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/gaurav46/charts/unbak:0.1.0
gh attestation verify oci://ghcr.io/gaurav46/charts/unbak:0.1.0 --owner gaurav46
```

## Recommended next

- **release-please** to generate the changelog and version bumps from Conventional Commit titles.
- **MSRV job** (`cargo +<msrv> check --workspace`) — `Cargo.toml` already sets `rust-version = "1.100.1"`, so only adding a dedicated MSRV check job remains.
- **Coverage** with `cargo-llvm-cov`, uploaded as an artifact; a coverage floor on the decoder and de-id crates.
- **Scale tests** on a credentialed, maintainer-triggered workflow running on self-hosted or larger
  runners (1 TB nightly, 10 TB monthly), never on fork PRs.
- **OSS-Fuzz** application once the repository is public, for continuous fuzzing of the decoders.
- **Docs site** (mdBook or Docusaurus) deployed to GitHub Pages from `docs/`, including the deck.
