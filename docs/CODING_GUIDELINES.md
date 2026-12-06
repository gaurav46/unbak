# Coding guidelines

These rules apply to every contribution, human or AI-assisted. The **must** rules are enforced in
review and, where possible, by CI. The **prefer** items are defaults you can depart from with a reason
in the PR.

## 1. Data safety comes first

| Rule | Why |
|---|---|
| **Must** wrap sensitive values (row values, samples, keys, passwords, tokens) in `Sensitive<T>`. Its `Debug`/`Display` print `<redacted>`. | Logs, panics and errors are the most common leak path. |
| **Must not** put a row value, sample, key or credential into `format!`, `tracing` fields, error messages, metric labels, panic messages or test snapshots. Log identifiers (table, column, partition, run id), counts and sizes instead. | The same reason. The CI canary scan fails the build if a planted value shows up. |
| **Must** apply deny-by-default: decode and emit only the columns and rows of the approved, compiled policy. A source that ignores `ReadPlan::projection` is a bug, not a slowdown. | ADR 0006. |
| **Must** keep key material in `unbak-keys` types (zeroizing, `mlock`ed buffers). Never `Clone` key bytes into a plain `Vec<u8>`, `String` or struct. | ADR 0008. |
| **Must** use only synthetic data in tests and fixtures (`unbak-testkit` generators and factory backups). | ADR 0009. The repository is public. |

## 2. Rust

### Safety and robustness

- `#![forbid(unsafe_code)]` at the top of every crate. The only exceptions are crates that list a
  reviewed reason in their README, such as `unbak-keys` for `mlock`. Each `unsafe` block carries a
  `// SAFETY:` comment.
- **Decoders treat every byte as hostile:**
  - Read lengths and offsets as integers and **validate them against the enclosing buffer** before
    use. Use `checked_add`, `checked_mul`, `usize::try_from`; plain `as` casts are not allowed on
    values read from a file.
  - Slice with `get(a..b)`, returning an error on `None`. Never index with `[a..b]` on untrusted offsets.
  - Cap every loop driven by a value read from a file (record counts, chain lengths) and detect cycles in page chains.
  - Cap decompressed sizes, and get every allocation sized from input through `ByteBudget::reserve`.
- No `unwrap()`, `expect()` or `panic!` on any path that input can reach in library code. They are
  allowed in tests, in `build.rs`, and for invariants that are documented as impossible
  (`expect("reason")`). `clippy::unwrap_used` and `clippy::expect_used` are warnings in library crates.
- No unbounded growth: channels are bounded and buffers are reserved from the budget. Every queue gets a documented cap.

### Errors

- Library crates define typed errors with `thiserror`. Each error says *what* failed and *where*
  (file offset, page id, table, partition), never *which value*.
- `anyhow` (or `eyre`) only in binaries (`unbak-cli`, `unbak-server` `main`, `unbak-worker` `main`) and tests.
- Distinguish **corrupt or hostile input** (`InvalidInput`, fail the partition, no retry), **transient**
  errors (I/O or network, retry with backoff), and **bugs** (an internal invariant broke).

### Async and concurrency

- Tokio runtime. Do not block inside async code: CPU-heavy decode runs in `spawn_blocking` or a
  dedicated Rayon pool sized by configuration.
- Every long-running task observes a `CancellationToken`, and cancellation must release budget and leases.
- Prefer message passing through bounded channels to shared mutable state. Never hold a `Mutex` across `.await`.

### Data path

- Arrow `RecordBatch` is the interchange between stages. Do not invent a parallel row type.
- Target batch sizes by bytes (from config), not by rows.
- Partition and block boundaries are a pure function of the input, never of timing (ADR 0010).
  A test must show that re-running a partition gives byte-identical output.

### Style and structure

- `rustfmt` defaults (see `rustfmt.toml`). Clippy with `-D warnings`, plus `clippy::pedantic` in
  `source-*`, `unbak-deid`, `unbak-policy` and `unbak-keys`.
- Workspace lints live in the root `Cargo.toml` `[workspace.lints]`. Crates opt in with `lints.workspace = true`.
- Public items have rustdoc. Each crate has a `README.md` covering its purpose, invariants and owner (agent role).
- Module size: split when a file passes ~800 lines or mixes concerns.
- Naming: `snake_case` for crates and modules. Connector crates are `source-<name>` and `sink-<name>`.
  Format-structure types use the spec's name (for example `PageHeader`, `RowOverflowPointer`), with the source cited in `docs/formats/`.

### Dependencies

- Each new dependency needs a sentence in the PR on why it is needed, along with its licence and
  maintenance status. `cargo deny check` must pass: licences are an allow-list, and GPL/AGPL are rejected.
- Prefer crates already in the tree. Avoid `openssl`; use `rustls` and RustCrypto/`aws-lc-rs`.
- Default features off where practical. No git dependencies on `main`.
- Commit `Cargo.lock`. CI builds with `--locked`.

### Tests

| Kind | Where | Required for |
|---|---|---|
| Unit | `#[cfg(test)]` in the module | All logic |
| Property (`proptest`) | `tests/` | De-identification invariants, type mappings, policy compilation |
| Fuzz (`cargo-fuzz`) | `fuzz/fuzz_targets/` | Every parser layer, and every new header or record format |
| Oracle | `unbak-testkit` | Decoder changes: compare against a SQL Server restore |
| Round-trip | `tests/` with Testcontainers | Sink changes |
| Snapshot (`insta`) | `tests/` | CLI `--json` output and generated DDL. No data values in snapshots |

Tests must be deterministic (seeded RNG, no wall-clock assertions) and runnable offline except for
Docker-based suites, which are marked `#[ignore]`. Name the quick ones `smoke_*`: PR CI runs
`cargo test -- --ignored smoke_`, and the nightly workflow runs every ignored test (see [ci.md](ci.md)).

## 3. TypeScript and React (`ui/`)

- TypeScript `strict: true`, with `noUncheckedIndexedAccess`. No `any` except at clearly marked boundaries.
- API types are **generated** from the server's `openapi.json` (`npm run gen:api`). Never edit them by
  hand or duplicate them. Data fetching goes through TanStack Query hooks in `ui/src/api/`.
- ESLint (typescript-eslint, react-hooks, jsx-a11y) and Prettier, both run in CI.
- **Never render unmasked sample values** unless the session holds the approver role and the user
  explicitly unmasked them. Masked values come from the server, and the UI never unmasks locally.
- Business rules (four-eyes approval, lower-env validation) are enforced by the server. The UI reflects them and does not re-implement them.
- Accessibility: every interactive element is reachable by keyboard and has an accessible name. Colour is never the only signal.
- Wide schema grids use virtualization (TanStack Table + virtual). Assume tables can have thousands of columns.
- Tests: Vitest with Testing Library for components, and Playwright for flows (`ui/e2e/`). Mock the API with MSW.

## 4. Database and migrations

- `sqlx` migrations in `migrations/`, numbered and **reversible** (`up` and `down`).
- Never put data, secrets or environment-specific values in migrations.
- Queries use compile-time-checked `sqlx::query!` macros. Offline data (`.sqlx/`) is committed.
- Policy versions, approvals and audit rows are append-only. No `UPDATE` or `DELETE` on them outside retention jobs.

## 5. Commits, PRs and docs

- Conventional Commits in PR titles (`feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`), with the crate as scope.
- DCO sign-off on every commit (`git commit -s`).
- A behaviour change updates the relevant doc in the same PR: `docs/plan/`, a crate README, or `docs/formats/`.
- Architecture decisions get an ADR (`docs/adr/NNNN-title.md`: context, decision, consequences).
- The deck is generated: edit `docs/deck/source/` and run `python3 docs/deck/build.py`. CI checks the built file is up to date.
