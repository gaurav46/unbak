# CLAUDE.md

unbak: backups and databases → governed, documented, optionally de-identified datasets in ClickHouse and Iceberg.
The plan is in `docs/plan/` (start at `docs/plan/README.md`). Decisions are in `docs/adr/`.

## Layout (target)

- `crates/` Rust workspace: `unbak-core` (traits, byte budget, runtime), `unbak-types`, `unbak-policy`,
  `unbak-deid`, `unbak-classify`, `source-*`, `sink-*`, `unbak-server` (Axum), `unbak-worker`,
  `unbak-cli`, `unbak-testkit`
- `ui/` React + TS + Vite · `deploy/` compose + helm · `fuzz/` cargo-fuzz · `docs/formats/` format notes

## Non-negotiables

- **No real PHI/PII anywhere in the repo, tests, logs or PRs.** Use only factory-generated synthetic data.
- **Deny by default** (ADR 0006): never decode or emit a column or row that the approved policy doesn't allow.
- **No `unsafe`** in decoder, de-id or policy crates. Use checked arithmetic and validate every length read from a file.
- **Every allocation that scales with data goes through `ByteBudget`.**
- **Sensitive values** use the `Sensitive<T>` wrapper. Never put them in `format!`, logs, errors or metric labels.
- **Clean room** (ADR 0007): never copy or translate GPL code (OrcaMDF, Internals Viewer).
- Changing the trait contracts (`Source`, `Sink`, `Transform`, `TypeMapper`, `KeyProvider`) needs an ADR and the architect's review, in its own PR.
- Stay inside your workstream's owned paths (see `.claude/agents/`).

## Checks before every PR

```
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo deny check
(cd ui && npm run lint && npm test)   # if ui/ changed
```

## Subagents

`.claude/agents/`: architect, mssql-format, sink-engineer, governance, control-plane, frontend,
test-factory, security-reviewer. See `docs/plan/05-subagents.md` for ownership and the parallel workflow.
