# CI and repository settings

## Workflows

| Workflow | Trigger | What it does | Active now? |
|---|---|---|---|
| `ci.yml` · **detect** | PR, push to `main`, merge queue | Finds which parts exist (`Cargo.toml`, `fuzz/`, `ui/`) and discovers `fuzz/Cargo.toml` targets so CI stays green on a docs-only tree | Yes |
| `ci.yml` · **rust** | same | `cargo fmt --check`, `clippy -D warnings` (root and `fuzz/`), `cargo test`, `cargo doc -D warnings` (all `--locked`, pinned to Rust `1.100.0`) | Yes |
| `ci.yml` · **integration-smoke** | same | Docker-backed `#[ignore]` tests named `smoke_*` (factory smoke set, ClickHouse round-trip) | Yes |
| `ci.yml` · **deny** | same | `cargo-deny` (root and `fuzz/`): licence allow-list (no GPL/AGPL), RustSec advisories, banned crates (`openssl`), crates.io only | Yes |
| `ci.yml` · **fuzz-smoke-target** & **fuzz-smoke** | same | Runs each discovered `cargo-fuzz` target in a parallel `fail-fast: false` matrix for 60 s (`--target x86_64-unknown-linux-gnu`), uploading crash inputs per target as `fuzz-artifacts-<target>` (14-day retention), aggregated by the stable `Fuzz smoke (60 s per target)` summary check | Yes |
| `ci.yml` · **ui** | same | `npm ci`, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e` (Playwright) | Yes |
| `ci.yml` · **docs** | same | Deck HTML matches `docs/deck/source/`; relative Markdown links resolve (lychee, offline) | Yes |
| `ci.yml` · **helm** | same | `helm lint` and `deploy/helm/verify_render.py` render/CLI contract checks | Yes |
| `ci.yml` · **workflows** | same | Verifies every job in `.github/workflows/*.yml` declares a positive integer `timeout-minutes`, every external `uses:` action is pinned to a 40-character commit SHA, and every external container image in `Dockerfile` and `deploy/docker-compose.yml` is pinned to a `@sha256:` digest | Yes |
| `ci.yml` · **containers** | same | Builds both `Dockerfile` targets (`unbak-server`, `unbak-worker`) with `--locked` without pushing | Yes |
| `ci.yml` · **pr-title** | PR | PR title follows Conventional Commits (it becomes the squash commit) | Yes |
| `ci.yml` · **dco** | PR | Every non-bot commit has `Signed-off-by` | When `ENFORCE_DCO=true` |
| `ci.yml` · **internal-terms** | PR from this repo, push | Fails if any file or PR commit message matches the secret pattern; prints file names only | When the secret is set |
| `release.yml` | `v*` tag, manual dry-run | Builds release binaries (`cargo-zigbuild` for Linux/Windows, native `cargo build` for macOS), pushes multi-arch GHCR distroless images (`linux/amd64`, `linux/arm64`), generates `SHA256SUMS` + SBOMs (`cargo-cyclonedx`, `syft`), signs with keyless `cosign`, attaches SLSA provenance | Yes |
| `nightly.yml` | daily, manual | New advisories (root and `fuzz/`), the full Docker integration and factory matrix, and a parallel `fail-fast: false` 10-minute fuzz campaign per discovered target (`--target x86_64-unknown-linux-gnu`), uploading crash inputs as `fuzz-crashes-<target>` (30-day retention) | Yes |
| `codeql.yml` | PR, push, weekly | CodeQL for workflows, Rust and TypeScript | When `ENABLE_CODE_SCANNING=true` |
| `scorecard.yml` | push, weekly | OpenSSF Scorecard supply-chain checks, published to the Security tab | When `ENABLE_CODE_SCANNING=true` |
| `dependency-review.yml` | PR | Blocks new vulnerable (≥ moderate) or non-allow-listed-licence dependencies | When `ENABLE_CODE_SCANNING=true` |
| `dependabot.yml` | weekly | Grouped updates for Cargo (`/` and `/fuzz`), npm (`/ui`), GitHub Actions, Docker (`/`), and Docker Compose (`/deploy`) | Yes |

**SHA-256 repository.** This repository uses SHA-256 object IDs. Every workflow sets
`GIT_DEFAULT_HASH: sha256` so that `actions/checkout`'s `git init` can fetch 64-character commit
IDs. Keep it in any new workflow, or checkout fails with "couldn't find remote ref".

**Job timeouts.** Every job across `.github/workflows/*.yml` must declare an explicit positive
integer `timeout-minutes` so hung steps cannot stall runners for GitHub's 360-minute default
(PR jobs are capped at 5–30 minutes; `ui/playwright.config.ts` also sets a 10-minute CI
`globalTimeout` inside the 20-minute `ui` job so `playwright-report/` still uploads on hangs).
Verify locally before pushing:

```bash
python3 .github/scripts/check_workflow_timeouts.py
python3 .github/scripts/check_workflow_pins.py
python3 .github/scripts/check_container_pins.py
```

**Action SHA pinning.** Every external `uses:` reference across `.github/workflows/*.yml` is pinned
to a full 40-character lowercase commit SHA with a trailing version comment (for example, `# v7.0.1`)
so upstream tag retargeting cannot inject code into CI or release runners while Dependabot continues
to open weekly SHA update PRs.

**Container image digest pinning.** Every external image reference in `Dockerfile` (including
`# syntax=`, `ARG`-backed `FROM` defaults, and runtime stages) and `deploy/docker-compose.yml` is
pinned to both a tag and a multi-arch (`linux/amd64` + `linux/arm64`) `@sha256:` manifest list
digest so builds are reproducible and immune to upstream tag drift while Dependabot updates tags
and digests weekly.

All workflows default to top-level `permissions: contents: read` (granting narrower job-level
permissions only where needed, such as SARIF upload in `scorecard.yml` and `codeql.yml` or
publishing in `release.yml`), check out with `persist-credentials: false`, and pass untrusted
values (PR titles, SHAs) through `env`, never interpolated into scripts.

## Pre-PR verification commands

These are the exact commands enforced by `.github/workflows/ci.yml`. Run the sections relevant to
your change before pushing a branch or opening a pull request.

### Rust (`rust` and `deny` jobs)

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo fmt --manifest-path fuzz/Cargo.toml --all --check
cargo clippy --manifest-path fuzz/Cargo.toml --all-targets --locked -- -D warnings
cargo test --workspace --all-features --locked
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --all-features --no-deps --locked
cargo deny --all-features --locked check
cargo deny --manifest-path fuzz/Cargo.toml --all-features --config deny.toml check
```

### UI (`ui` job)

```bash
cd ui
npm ci
npm run format:check
npm run lint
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
python3 -m unittest discover -s .github/scripts -p 'test_*.py' -v
```

### Docs and deck (`docs` job)

```bash
python3 docs/deck/build.py
git diff --exit-code -- docs/deck/unbak-plan.html
lychee --offline --no-progress './**/*.md'
```

### Docker-backed smoke tests and container builds (`integration-smoke` and `containers` jobs)

```bash
cargo test --workspace --all-features --locked -- --ignored smoke_
```

See [Release workflow and local container builds](#release-workflow-and-local-container-builds)
below for the local `docker build` commands for `unbak-server` and `unbak-worker`.

## One-time repository settings

Do these in **Settings** on GitHub; they can't be committed.

1. **Branch ruleset for `main`**: require a pull request, 1 approval (2 for CODEOWNERS paths),
   "Require review from Code Owners", dismiss stale approvals, require conversation resolution,
   squash merge only, linear history, block force pushes and deletion.
   **Required status checks:** `Detect components`, `Docs · deck up to date, links`,
   `PR title · Conventional Commits`. Add `Rust · fmt, clippy, test, doc`, `cargo-deny · …`,
   `UI · …` and `DCO sign-off` as each comes online.
2. **Security**: turn on private vulnerability reporting (used by SECURITY.md), Dependabot alerts
   and security updates, and secret scanning with **push protection**. These are free on public
   repositories.
3. **Secret** `INTERNAL_TERMS_REGEX`: an extended regex (case-insensitive) of internal company,
   product, customer and host names that must never appear in the repo. It is stored as a secret so
   the list itself stays private.
4. **Variables**: `ENABLE_CODE_SCANNING=true` once the repo is public (or has GitHub Code
   Security), and `ENFORCE_DCO=true` when external contributions open.
5. **Actions**: allow only GitHub-authored and verified-creator actions plus the ones used here, and
   set the default `GITHUB_TOKEN` to read-only. Require approval to run workflows for first-time contributors.

## Release workflow and local container builds

`.github/workflows/release.yml` builds and publishes verifiable releases for all three binaries (`unbak`, `unbak-server`, `unbak-worker`) and both container images (`ghcr.io/gaurav46/unbak-server`, `ghcr.io/gaurav46/unbak-worker`):

- **Tagged releases (`v*`)**: pushing a tag such as `v0.1.0` builds release archives (cross-compiled with `cargo-zigbuild` for Linux `x86_64`, Linux `aarch64`, and Windows `x86_64` CLI, and natively compiled on `macos-latest` for macOS `aarch64`), builds and pushes multi-arch (`linux/amd64`, `linux/arm64`) distroless images tagged with the semver version stripped of the `v` prefix (matching `deploy/helm/unbak/Chart.yaml`), generates `SHA256SUMS`, Rust CycloneDX SBOMs (`cargo-cyclonedx`), and container SPDX SBOMs (`syft`), signs container digests and `SHA256SUMS` with keyless `cosign`, attaches SLSA build provenance (`actions/attest-build-provenance`), and creates the GitHub Release.
- **Dry-runs (`workflow_dispatch`)**: manually triggering the workflow builds all binary targets, generates `SHA256SUMS` and SBOMs, and validates container builds without pushing to GHCR or publishing a GitHub Release.

Build and verify the distroless containers locally:

```bash
docker build --target unbak-server -t unbak-server:local .
docker build --target unbak-worker -t unbak-worker:local .

# Verify non-root UID 65532 + read-only rootfs compatibility (matches Helm securityContext):
docker run --rm --user 65532:65532 --read-only --cap-drop ALL \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -p 8080:8080 unbak-server:local --bind=0.0.0.0:8080
```

Verify published release artifacts:

```bash
sha256sum -c SHA256SUMS
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp 'https://github.com/gaurav46/unbak/.github/workflows/release.yml@refs/tags/v.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  SHA256SUMS
cosign verify \
  --certificate-identity-regexp 'https://github.com/gaurav46/unbak/.github/workflows/release.yml@refs/tags/v.*' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/gaurav46/unbak-server:0.1.0
gh attestation verify oci://ghcr.io/gaurav46/unbak-server:0.1.0 --owner gaurav46
```

## Recommended next

- **release-please** to generate the changelog and version bumps from Conventional Commit titles.
- **MSRV job** (`cargo +<msrv> check --workspace`) — `Cargo.toml` already sets `rust-version = "1.100.0"`, so only adding a dedicated MSRV check job remains.
- **Coverage** with `cargo-llvm-cov`, uploaded as an artifact; a coverage floor on the decoder and de-id crates.
- **Scale tests** on a credentialed, maintainer-triggered workflow running on self-hosted or larger
  runners (1 TB nightly, 10 TB monthly), never on fork PRs.
- **OSS-Fuzz** application once the repository is public, for continuous fuzzing of the decoders.
- **Docs site** (mdBook or Docusaurus) deployed to GitHub Pages from `docs/`, including the deck.
