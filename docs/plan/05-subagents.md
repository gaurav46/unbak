# 5 · Subagents and the parallel workflow

The work runs two ways at once, as you chose:

1. **Repo subagents** (`.claude/agents/*.md`). Specialists that any Claude Code session
   (local or cloud) can delegate to. Each one owns a part of the tree and has a narrow brief.
2. **Parallel cloud sessions**, one per workstream (W*n.m* in [04](04-phases.md)). Each session gets
   its own branch and PR. An **orchestrator session** creates them, tracks them, and integrates.

## 5.1 Roster

| Agent | Owns | Writes code? | Typical model need |
|---|---|---|---|
| `architect` | `crates/unbak-core/`, `crates/unbak-types/`, `docs/adr/`, `Cargo.toml` (workspace), cross-crate API review | Yes (core only) | Deep reasoning |
| `mssql-format` | `crates/source-mssql-bak/`, `fuzz/` decoder targets, format notes in `docs/formats/` (note: `crates/source-postgres/` is a merged P4 source crate alongside `crates/source-mssql-bak/`) | Yes | Deep reasoning |
| `sink-engineer` | `crates/sink-clickhouse/`, `crates/sink-iceberg/`, later `sink-delta` | Yes | Standard |
| `governance` | `crates/unbak-policy/`, `crates/unbak-deid/`, `crates/unbak-classify/` | Yes | Standard |
| `control-plane` | `crates/unbak-server/`, `crates/unbak-worker/`, `crates/unbak-cli/`, `crates/unbak-keys/`, `migrations/`, `deploy/` | Yes | Standard |
| `frontend` | `ui/` | Yes | Standard |
| `test-factory` | `crates/unbak-testkit/`, `testdata/`, `.github/workflows/`, `ui/e2e/`, factory scripts, oracle/round-trip/E2E suites | Yes | Standard |
| `security-reviewer` | Reviews only: decoders, key paths, PHI in logs, deps, unsafe | No (read-only + report) | Deep reasoning |

Each definition lists the agent's **ownership boundary** (paths it may edit), its **contracts**
(the traits and APIs it must not change without the architect), its **definition of done**,
and the checks it must run before handing back.

## 5.2 Contracts that let streams run in parallel

1. **Traits frozen at P0 exit.** `Source`, `Sink`, `Transform`, `TypeMapper`, `KeyProvider` and
   `ByteBudget` are versioned. A change needs an ADR and the `architect`'s review, and it lands in
   its own PR before any dependent work.
2. **OpenAPI is the UI/server seam.** The server publishes `openapi.json` in CI, and the UI
   generates its types from it. The UI works against a mock server (MSW) until the endpoints land.
3. **Fixtures are the decoder/sink seam.** `unbak-testkit` publishes Arrow IPC fixtures for each
   factory case, so sinks and governance never wait for the decoder.
4. **The metadata schema** is owned by `control-plane`. Other streams request migrations through it.

## 5.3 Orchestrator loop (per phase)

```
1. Orchestrator reads docs/plan/04-phases.md and creates one cloud session per workstream:
     branch  claude/<phase>-<workstream>   e.g. claude/p1-w1.2-policy-deid
     prompt  = workstream brief + agent role + exit criteria + contracts + "open a PR to main when done"
2. Each session: plan → implement in its owned paths → run checks → PR (template: goal, scope, tests, risks).
3. security-reviewer + architect review each PR (as subagents in the orchestrator or a review session).
4. Orchestrator merges in dependency order and runs the phase's E2E demo on main.
5. Phase gate: check exit criteria, record results in docs/plan/status.md, re-estimate next phase.
```

Rules for every session:

- Stay inside your owned paths. A change outside them goes to the owning agent, or into a separate PR.
- No real PHI, ever, and nothing internal: the repo is open source. Use only factory-generated synthetic
  data. Real production backups are used only for the private P0 measurement, on a controlled machine,
  and are never committed. Their results are reported as aggregate numbers only.
- Every PR runs `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`, `cargo deny check`,
  and `npm run lint && npm test` for UI changes.

## 5.4 P0/P1 session map

| Session | Agent | Depends on |
|---|---|---|
| p0-w0.1-workspace | architect | none |
| p0-w0.2-factory | test-factory | none (scripts plus containers only) |
| p0-w0.3-spike | mssql-format | factory samples (the repo `.bak` samples can start it) |
| p0-w0.4-ch-skeleton | sink-engineer | w0.1 traits |
| p1-w1.1-bak-source | mssql-format | P0 gate |
| p1-w1.2-policy-deid | governance | traits, testkit fixtures |
| p1-w1.3-classifier | governance | traits, testkit fixtures |
| p1-w1.4-control-plane | control-plane | traits |
| p1-w1.5-ch-sink | sink-engineer | w0.4 |
| p1-w1.6-ui | frontend | OpenAPI draft from w1.4 (mock first) |
| p1-w1.7-tests | test-factory | rolling |
| p1-w1.8-security | security-reviewer | rolling, reviews every PR |

## 5.5 Goals per agent (what "good" looks like)

- **mssql-format:** byte-exact against the oracle for every factory case in scope; zero `unsafe`; every header length checked; a fuzz target per layer; and a 1-page note in `docs/formats/` for each decoded structure, with sources cited.
- **governance:** property tests show determinism, FK preservation, interval preservation, and that no `phi.direct` value survives in lower-env output.
- **sink-engineer:** idempotent retries (re-running a partition produces no duplicates), DDL matches the type matrix, and least-privilege credentials.
- **control-plane:** every mutation is audited; RBAC is tested per endpoint; migrations are reversible.
- **frontend:** every screen has a Playwright smoke test and keyboard access; no unmasked values are rendered unless the user holds the approver role.
- **test-factory:** the matrix runs in CI within the time budget (nightly for the full matrix, PR for the smoke set).
- **security-reviewer:** a findings report per PR; any blocking finding stops the merge.
