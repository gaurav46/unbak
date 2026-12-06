# CI and repository settings

## Workflows

| Workflow | Trigger | What it does | Active now? |
|---|---|---|---|
| `ci.yml` · **detect** | PR, push to `main`, merge queue | Finds which parts exist (`Cargo.toml`, `fuzz/`, `ui/`) so CI stays green on a docs-only tree | Yes |
| `ci.yml` · **rust** | same | `cargo fmt --check`, `clippy -D warnings`, `cargo test`, `cargo doc -D warnings` (all `--locked`) | When `Cargo.toml` lands |
| `ci.yml` · **integration-smoke** | same | Docker-backed `#[ignore]` tests named `smoke_*` (factory smoke set, ClickHouse round-trip) | With Rust |
| `ci.yml` · **deny** | same | `cargo-deny`: licence allow-list (no GPL/AGPL), RustSec advisories, banned crates (`openssl`), crates.io only | With Rust |
| `ci.yml` · **audit** | same | `cargo-audit --deny warnings` on `Cargo.lock` (RustSec advisories, unmaintained and yanked crates) | With Rust |
| `ci.yml` · **fuzz-smoke** | same | Every `cargo-fuzz` target for 60 s; crash inputs uploaded as artifacts | When `fuzz/` lands |
| `ci.yml` · **ui** | same | `npm ci`, lint, typecheck, test, build | When `ui/` lands |
| `ci.yml` · **docs** | same | Deck HTML matches `docs/deck/source/`; relative Markdown links resolve (lychee, offline) | Yes |
| `ci.yml` · **pr-title** | PR | PR title follows Conventional Commits (it becomes the squash commit) | Yes |
| `ci.yml` · **dco** | PR | Every non-bot commit has `Signed-off-by` | When `ENFORCE_DCO=true` |
| `ci.yml` · **internal-terms** | PR from this repo, push | Fails if any file or PR commit message matches the secret pattern; prints file names only | When the secret is set |
| `nightly.yml` | daily, manual | New advisories, the full Docker integration and factory matrix, a 10-minute fuzz campaign per target | With Rust/fuzz |
| `codeql.yml` | PR, push, weekly | CodeQL for workflows, Rust and TypeScript | When `ENABLE_CODE_SCANNING=true` |
| `scorecard.yml` | push, weekly | OpenSSF Scorecard supply-chain checks, published to the Security tab | When `ENABLE_CODE_SCANNING=true` |
| `dependency-review.yml` | PR | Blocks new vulnerable (≥ moderate) or non-allow-listed-licence dependencies | When `ENABLE_CODE_SCANNING=true` |
| `dependabot.yml` | weekly | Grouped updates for Cargo, npm (`/ui`) and GitHub Actions | Yes (Cargo/npm once their manifests exist) |

**Pinned toolchain.** `rust-toolchain.toml` pins the stable release (currently 1.100.1), the root
`Cargo.toml` declares the same `rust-version`, and every workflow installs that release with
`dtolnay/rust-toolchain@master` (`toolchain: "1.100.1"`). Bump all three together. The fuzz jobs
use nightly explicitly (`cargo +nightly fuzz`); `fuzz/` is its own Cargo workspace.

**SHA-256 repository.** This repository uses SHA-256 object IDs. Every workflow sets
`GIT_DEFAULT_HASH: sha256` so that `actions/checkout`'s `git init` can fetch 64-character commit
IDs. Keep it in any new workflow, or checkout fails with "couldn't find remote ref".

All workflows default to `permissions: contents: read`, check out with `persist-credentials: false`,
and pass untrusted values (PR titles, SHAs) through `env`, never interpolated into scripts.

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

## Recommended next (when there is something to release)

- **Release workflow** with `cargo-dist` (or `cargo-zigbuild`) for CLI/server binaries (Linux x86_64/arm64,
  macOS, Windows CLI), multi-arch container images, **cosign keyless signing**, SBOMs (`cargo-cyclonedx`,
  `syft`), and SLSA build provenance (`actions/attest-build-provenance`), triggered by a `v*` tag.
- **release-please** to generate the changelog and version bumps from Conventional Commit titles.
- **Pin actions to commit SHAs** (Scorecard flags tags). Dependabot keeps SHA pins up to date and
  rewrites the version comments. `pinact` or `ratchet` can do the first pass.
- **MSRV job** if `rust-version` ever falls behind the pinned toolchain (`cargo +<msrv> check --workspace`). Today they are equal, so the main Rust job is the MSRV check.
- **Coverage** with `cargo-llvm-cov`, uploaded as an artifact; a coverage floor on the decoder and de-id crates.
- **Scale tests** on a credentialed, maintainer-triggered workflow running on self-hosted or larger
  runners (1 TB nightly, 10 TB monthly), never on fork PRs.
- **OSS-Fuzz** application once the repository is public, for continuous fuzzing of the decoders.
- **Docs site** (mdBook or Docusaurus) deployed to GitHub Pages from `docs/`, including the deck.
