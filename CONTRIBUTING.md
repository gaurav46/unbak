# Contributing to unbak

Thanks for helping. unbak is Apache-2.0 open source. This page covers how to propose a change.
Read [docs/CODING_GUIDELINES.md](docs/CODING_GUIDELINES.md) for how to write it.

## Ground rules (read these first)

1. **No real data, ever.** Do not put real backups, real schemas, real patient or member data, or
   real credentials in code, tests, fixtures, issues, PRs, logs or screenshots. Use the synthetic
   backup factory (`unbak-testkit`) or hand-made minimal inputs.
2. **Nothing internal.** Do not add company, customer or internal system names, hostnames or URLs.
   Host-specific integrations belong in their own repositories and use the public embedding API.
3. **Security problems go to [SECURITY.md](SECURITY.md)**, not to public issues.
4. **Clean room.** Never copy or translate code from GPL projects (for example OrcaMDF or Internals
   Viewer) or from closed-source tools. Permissive specifications may be followed, with attribution
   in `docs/formats/`.
5. Be kind. We follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- For anything beyond a small fix, **open an issue first** so we can agree on the approach.
- Changes to the core trait contracts (`Source`, `Sink`, `Transform`, `TypeMapper`, `KeyProvider`),
  the metadata schema, the policy model or the security model need an **ADR** in `docs/adr/`
  (copy the shape of an existing one) and go in their own PR.
- New connectors: a connector is one crate that implements the traits, plus oracle or round-trip
  tests. It must not change any other crate. See "Adding a crate" in the
  [coding guidelines](docs/CODING_GUIDELINES.md).

## Development setup

[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) walks through checking out, installing the tools, building,
running the CLI, server, worker and UI, and running every kind of test. In short, you need:

- Git with SHA-256 repository support (2.42 or newer recommended)
- Rust via `rustup` (`rust-toolchain.toml` pins `1.100.1` and its components), plus `cargo-deny`
- Node.js 26 (22 LTS also works), for `ui/` (plus Playwright Chromium via `cd ui && npx playwright install --with-deps chromium` for `npm run test:e2e`)
- Docker, for the local stack (Postgres, ClickHouse, an S3-compatible object store), the backup factory and `smoke_*` tests
- Python 3.10 or newer, for the backup factory and the deck in `docs/deck/`, plus PyYAML (`python3-yaml`) for `deploy/helm/verify_render.py` and `.github/scripts/` workflow checks
- Helm 3 (`v3.17.2` or compatible), for `deploy/helm/verify_render.py` chart lint and render contract checks
- `lychee`, required for offline Markdown link checks (`lychee --offline --no-progress './**/*.md'`, enforced by `.githooks/pre-commit` on staged `.md` files and by CI; installed by `bash .agents/install.sh`)

Enable the repository's native Git hooks once per clone (done automatically by `bash .agents/install.sh`):

```bash
git config core.hooksPath .githooks
```

The hooks run fast staged checks on `pre-commit` (`cargo fmt` for workspace and `fuzz/`, `ui/` `npm run format:check` and `npm run lint`, `docs/deck/unbak-plan.html` freshness, `deploy/dev` Python unit tests, `check_doc_sync.py`, and required offline `lychee` link checks for Markdown commits), enforce `Signed-off-by` on `commit-msg`, and run path-scoped checks on `pre-push` (`python3 .github/scripts/check_ignored_tests.py` on Rust or workflow/script changes; `cargo clippy`, `cargo deny check`, and `RUSTDOCFLAGS="-D warnings" cargo doc`; `fuzz/` `clippy` and `cargo deny` on fuzz, manifest/lockfile, or fuzz path-dependency changes; non-mutating UI OpenAPI schema verification against `ui/src/api/generated/schema.ts` — fix with `(cd ui && npm run gen:api)` — and `ui/` `npm run check:unused` and `npm run typecheck`; `.github/scripts/` workflow, container-pin, and release-version policy checks and unit tests; `python3 .github/scripts/check_toolchain_sync.py` on `rust-toolchain.toml`, `Cargo.toml`, `Dockerfile`, `deploy/docker-compose.yml`, `migrations/*`, or workflow/script changes; `docker compose -f deploy/docker-compose.yml --profile app --profile ui config --quiet` on `deploy/docker-compose.yml` changes; and `python3 deploy/helm/verify_render.py`).

## Making a change

1. Fork the repository and create a branch from `main` (`feat/…`, `fix/…`, `docs/…`).
2. Keep each PR focused on one change. Small PRs get reviewed faster.
3. Write tests. Bug fixes need a regression test, and decoder fixes need a fuzz corpus entry or an oracle case.
4. Run the canonical CI-enforced checks locally before pushing: see
   [AGENTS.md](AGENTS.md#checks-before-every-pr) and
   [docs/ci.md#pre-pr-verification-commands](docs/ci.md#pre-pr-verification-commands) (Rust
   fmt/clippy/test/doc, fuzz fmt/clippy, `cargo deny`, UI checks including `npm run format:check`,
   lint, `npm run check:unused`, typecheck, unit tests, build, and Playwright E2E, Helm render verification, workflow policy
   checks, deck build, and offline `lychee` link checks).

5. **Sign off every commit** (Developer Certificate of Origin, below): `git commit -s`.
6. Use [Conventional Commits](https://www.conventionalcommits.org/) for the PR title, for example
   `feat(sink-iceberg): coordinator snapshot commit`. PRs are squash-merged, and the title becomes the commit.
7. Fill in the PR template, including the data-safety checklist.

## Review

- Every PR needs one maintainer approval and green CI.
- PRs that touch **security-critical paths** need a second maintainer approval, and CODEOWNERS
  enforces it. The paths are decoders (`crates/source-*`), keys (`crates/unbak-keys`), de-identification
  and policy (`crates/unbak-deid`, `crates/unbak-policy`), auth (`crates/unbak-server/src/auth.rs`) and
  CI/release workflows.
- Reviewers check for correctness, tests, deny-by-default, no sensitive values in logs or errors,
  and the coding guidelines.

## AI-assisted contributions

AI coding tools are welcome; this project's own plan uses agents. The same rules apply as for any
contribution: you are responsible for every line, you must understand and be able to explain it, and
it gets the same review. Say in the PR description if a substantial part was generated. Never paste
real data, secrets or private code into an AI tool while working on unbak.

## Developer Certificate of Origin

By signing off a commit (`Signed-off-by: Your Name <you@example.com>`, which `git commit -s` adds)
you certify the [Developer Certificate of Origin 1.1](https://developercertificate.org/): you wrote
the change or have the right to submit it under the project's licence. A CI check verifies the
sign-off. If you forget it, `git rebase --signoff main` fixes the branch.

## Licence

By contributing you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE), the licence of this project.
