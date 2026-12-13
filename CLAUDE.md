# CLAUDE.md

unbak (open source, Apache-2.0): backups and databases → governed, documented, optionally de-identified
datasets in ClickHouse and Iceberg.
The plan is in `docs/plan/` (start at `docs/plan/README.md`). Decisions are in `docs/adr/`.
How to contribute: `CONTRIBUTING.md`. How to write code: `docs/CODING_GUIDELINES.md` (follow it).
How to set up, build, run and test: `docs/DEVELOPMENT.md`. CI: `docs/ci.md`.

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
  metadata DB, with the KEK only from `UNBAK_KEK_FILE`, unwrapped into zeroizing, mlocked buffers.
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

PR titles use Conventional Commits (CI checks this).

```
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
cargo fmt --manifest-path fuzz/Cargo.toml --all --check
cargo clippy --manifest-path fuzz/Cargo.toml --all-targets --locked -- -D warnings
cargo test --workspace --all-features --locked
cargo deny check
cargo deny --manifest-path fuzz/Cargo.toml --all-features --config deny.toml check
docker build --target unbak-server -t unbak-server:local .
docker build --target unbak-worker -t unbak-worker:local .
(cd ui && npm run lint && npm run typecheck && npm test)   # if ui/ changed
python3 docs/deck/build.py                                 # if docs/deck/source/ changed
```

Docker-backed tests are `#[ignore]` and named `smoke_*` when quick: `cargo test --workspace -- --ignored smoke_`.
Tagged `v*` releases (and manual `workflow_dispatch` dry-runs) run `.github/workflows/release.yml` to publish cross-platform binaries, multi-arch GHCR distroless images (`ghcr.io/gaurav46/unbak-server` and `unbak-worker`), `SHA256SUMS`, SBOMs, keyless `cosign` signatures, and SLSA build provenance.
Commits are signed off (`git commit -s`).

## Subagents

`.claude/agents/`: architect, mssql-format, sink-engineer, governance, control-plane, frontend,
test-factory, security-reviewer. See `docs/plan/05-subagents.md` for ownership and the parallel workflow.
