# Coding guidelines

These rules apply to every contribution, human or AI-assisted. The **must** rules are enforced in
review and, where possible, by CI. The **prefer** items are defaults you can depart from with a reason
in the PR.

To set up a machine, build and run the project, see [DEVELOPMENT.md](DEVELOPMENT.md). For the PR
process, review and the DCO, see [CONTRIBUTING.md](../CONTRIBUTING.md).

## 1. Data safety comes first

| Rule | Why |
|---|---|
| **Must** wrap sensitive values (row values, samples, passwords, tokens) in `Sensitive<T>`, and key bytes in `SecretBytes` (both in `unbak-core`). Their `Debug`/`Display` print `<redacted>`. | Logs, panics and errors are the most common leak path. |
| **Must not** put a row value, sample, key or credential into `format!`, `tracing` fields, error messages, metric labels, panic messages or test snapshots. Log identifiers (table, column, partition, run id), counts and sizes instead. | The same reason. The CI canary scan fails the build if a planted value shows up. |
| **Must** apply deny-by-default: decode and emit only the columns and rows of the approved, compiled policy. A source that ignores `ReadPlan::projection` is a bug, not a slowdown. | ADR 0006. |
| **Must** keep key material in `unbak-keys` / `SecretBytes` types (zeroizing, non-reallocating). Never copy key bytes into a plain `Vec<u8>`, `String` or struct, and never derive `Clone` on a type that holds them. | ADR 0008. |
| **Must** take secrets from **files** (`UNBAK_KEK_FILE`, `--token-file`, `--*-password-file`), never as command-line flag values, plain environment values, or hard-coded test strings that look real. | Flags and environments leak through `ps`, shell history and crash reports. |
| **Must** use only synthetic data in tests and fixtures (`unbak-testkit` generators and factory backups). | ADR 0009. The repository is public. |
| **Must not** add company, customer or internal system names, hostnames or URLs anywhere, including commit messages. Use `example.com` / `.invalid` and generic names. | ADR 0009. CI checks a private term list. |

## 2. Rust

### Safety and robustness

- **No `unsafe`.** The workspace forbids it (`unsafe_code = "forbid"` in `[workspace.lints.rust]`),
  and every crate also starts with `#![forbid(unsafe_code)]`. No crate uses `unsafe` today. Adding
  any needs an ADR and a `security-reviewer` review; it is never allowed in decoder (`source-*`),
  de-identification, policy or classification crates. Each `unsafe` block would carry a `// SAFETY:` comment.
- **Decoders treat every byte as hostile:**
  - Read lengths and offsets as integers and **validate them against the enclosing buffer** before
    use. Use `checked_add`, `checked_mul`, `usize::try_from`; plain `as` casts are not allowed on
    values read from a file.
  - Slice with `get(a..b)`, returning an error on `None`. Never index with `[a..b]` on untrusted offsets.
  - Cap every loop driven by a value read from a file (record counts, chain lengths) and detect cycles in page chains.
  - Cap decompressed sizes, and get every allocation sized from input through `ByteBudget::reserve`.
  - Every new parser layer or record format gets a fuzz target in `fuzz/fuzz_targets/`.
- No `unwrap()`, `expect()` or `panic!` on any path that input can reach in library code. The
  workspace warns on `clippy::unwrap_used`, `expect_used` and `panic`, and CI turns warnings into
  errors. `clippy.toml` allows them in tests. Outside tests, an invariant that is truly impossible
  may use `expect("why this cannot fail")` with a local `#[expect(clippy::expect_used)]`.
- No unbounded growth: channels are bounded and buffers are reserved from the budget. Every queue gets a documented cap.

### Configuration and environment

- Library crates **must not** call `std::env::var` (it is a disallowed method in `clippy.toml`).
  Binaries (`unbak-cli`, `unbak-server`, `unbak-worker`) parse flags with `clap` and pass typed
  configuration down.
- The two reviewed exceptions are in `unbak-keys`, both marked with
  `#[expect(clippy::disallowed_methods)]` and a comment:
  1. `FileKekProvider::from_env` (`crates/unbak-keys/src/kek.rs`) reading the *path* in
     `UNBAK_KEK_FILE`.
  2. `read_env_opt` (`crates/unbak-keys/src/external.rs`) reading operator configuration
     environment variables for external secret store backends (`UNBAK_AWS_SECRETS_*`,
     `UNBAK_GCP_SECRETS_*`, `UNBAK_AZURE_KEYVAULT_*`, `UNBAK_VAULT_*`).
  Copy that pattern only with a reviewer's agreement.
- Tests and benches may read `UNBAK_TESTDATA_CACHE` (the synthetic factory cache) and `HOME`.
- Logging uses `tracing` with `RUST_LOG` (`EnvFilter`), set up only in binaries.

### Errors

- Library crates define typed errors with `thiserror`. Each error says *what* failed and *where*
  (file offset, page id, table, partition), never *which value*.
- `anyhow` only in binaries (`main.rs`) and tests.
- Distinguish **corrupt or hostile input** (`InvalidInput`, fail the partition, no retry), **transient**
  errors (I/O or network, retry with backoff), and **bugs** (an internal invariant broke).

### Async and concurrency

- Tokio runtime. Do not block inside async code: CPU-heavy decode and password hashing run in
  `spawn_blocking` or a dedicated pool sized by configuration (see `hash_password_async` in `unbak-server`).
- Every long-running task observes a `CancellationToken` (`tokio-util`), and cancellation must release budget and leases.
- Prefer message passing through bounded channels to shared mutable state. Never hold a `Mutex` across `.await`.

### Data path

- Arrow `RecordBatch` is the interchange between stages. Do not invent a parallel row type.
- Target batch sizes by bytes (from config), not by rows.
- Everything is partition-aware (ADR 0010): sources plan partitions, workers lease them, and the sink
  commits once per run. Partition and block boundaries are a pure function of the input, never of
  timing. A test must show that re-running a partition gives byte-identical output.
- The trait contracts (`Source`, `Sink`, `Transform`, `TypeMapper`, `KeyProvider`) and `ByteBudget`
  are frozen at v0 (ADR 0011). Changing them needs an ADR and the architect's review, in its own PR.

### Style and structure

- `rustfmt` with the repository `rustfmt.toml` (edition 2024, Unix newlines). Run `cargo fmt --all`.
- Lint levels live in the root `Cargo.toml` `[workspace.lints]` (`unsafe_code = "forbid"`,
  `missing_docs = "warn"`, `clippy::all` plus `allow_attributes`, `unwrap_used`, `expect_used`,
  `panic`). Workspace crates must use `#[expect(...)]` instead of `#[allow(...)]` for local lint
  suppressions. Every crate opts in with `[lints] workspace = true`. CI runs clippy with `-D warnings`.
- `#![warn(clippy::pedantic)]` at the top of `lib.rs` in the input-facing and governance crates:
  every `source-*`, `sink-iceberg`, `unbak-deid`, `unbak-policy`, `unbak-classify` and `unbak-keys`.
  New source and governance crates do the same.
- Public items have rustdoc (`missing_docs` is on). `cargo doc` must build with `-D warnings`.
- Each crate has a `README.md` covering its purpose, invariants and owner (agent role).
- Module size: split when a file passes ~800 lines or mixes concerns.
- Naming: `snake_case` for modules; crates are `unbak-<area>`, and connector crates are
  `source-<name>` and `sink-<name>`. Format-structure types use the spec's name (for example
  `PageHeader`, `RowOverflowPointer`), with the source cited in `docs/formats/`.

### Adding a crate

1. Create it under `crates/`, add it to `members` in the root `Cargo.toml`, and inherit
   `version`, `edition`, `rust-version`, `license` and `repository` with `*.workspace = true`.
2. Add `[lints] workspace = true`, `#![forbid(unsafe_code)]`, and `#![warn(clippy::pedantic)]` if it
   reads untrusted input or handles governance or keys.
3. Write its `README.md` (purpose, invariants, owner). If it is security-critical (decoder, keys,
   de-identification, policy, auth), add its path to `.github/CODEOWNERS`. If it starts a new area,
   add it to an agent's owned paths in `.claude/agents/`.
4. A connector depends only on `unbak-core` / `unbak-types` (plus its own libraries), implements the
   traits, ships oracle or round-trip tests, and changes no other crate.

### Dependencies

- Add new dependencies to `[workspace.dependencies]` in the root `Cargo.toml` with
  `default-features = false` where practical, and reference them from crates with `workspace = true`.
- Each new dependency needs a sentence in the PR on why it is needed, along with its licence and
  maintenance status. `cargo deny check` must pass: licences are an allow-list, GPL/AGPL are rejected,
  `openssl` is banned, and only crates.io is allowed (no git dependencies).
- Prefer crates already in the tree. Use `rustls` and RustCrypto/`aws-lc-rs` for crypto and TLS.
- Commit `Cargo.lock`. CI builds with `--locked`.

### Tests

| Kind | Where | Required for |
|---|---|---|
| Unit | `#[cfg(test)]` in the module | All logic |
| Property (`proptest`) | `crates/<crate>/tests/` | De-identification invariants, type mappings, policy compilation, budget and key handling |
| Fuzz (`cargo-fuzz`) | `fuzz/fuzz_targets/` | Every parser layer, and every new header or record format |
| Oracle | `crates/<crate>/tests/` with `unbak-testkit` and the factory cache | Decoder changes: compare against a SQL Server restore |
| Round-trip / E2E | `crates/<crate>/tests/`, Docker containers started by the test | Sink and worker changes |
| Contract | `crates/unbak-cli/tests/`, `crates/unbak-server/tests/` | CLI `--json` output, API and RBAC behaviour |
| Benchmark | `crates/<crate>/benches/` | Throughput-sensitive decoder changes |

- Tests must be deterministic (seeded RNG, no wall-clock assertions) and runnable offline.
- Tests that need Docker or the factory cache are `#[ignore = "reason"]`. Name the quick ones
  `smoke_*`: PR CI runs `cargo test -- --ignored smoke_`, and the nightly workflow runs every ignored
  test (see [ci.md](ci.md)). A test that needs the cache must fail with a clear message, or skip, when it is missing.
- Leak checks: tests that push data through de-id or a sink scan their output with the testkit
  `CanaryScanner` for the planted canaries in `testdata/factory/oracle/canaries.json`.
- Snapshot or golden files contain no data values, only structure (DDL, JSON shapes, counts).

### Checks to run before pushing

Run the canonical CI-enforced verification commands in
[ci.md#pre-pr-verification-commands](ci.md#pre-pr-verification-commands) before pushing.

## 3. TypeScript and React (`ui/`)

- TypeScript `strict: true`, with `noUncheckedIndexedAccess`. No `any` except at clearly marked boundaries.
- API types are **generated** from `ui/src/api/openapi.json` (`npm run gen:api`), which comes from the
  server (`unbak openapi --output ui/src/api/openapi.json`). Never edit `ui/src/api/generated/` by
  hand or duplicate those types. Data fetching goes through TanStack Query hooks in `ui/src/api/`.
- When an endpoint changes, update the MSW handlers and mock data in `ui/src/mocks/` in the same PR.
  Mock data is synthetic, like all test data.
- ESLint (typescript-eslint, react-hooks, jsx-a11y) and the TypeScript check run in CI
  (`npm run lint`, `npm run typecheck`). Format with Prettier and check it with `npm run format:check`.
- **Never render unmasked sample values** unless the session holds the `samples:unmask` permission
  and the user explicitly unmasked them. Masked values come from the server, and the UI never unmasks locally.
- Business rules (four-eyes approval, lower-env validation) are enforced by the server. The UI reflects them and does not re-implement them.
- Accessibility: every interactive element is reachable by keyboard and has an accessible name. Colour is never the only signal.
- Wide schema grids use virtualization (TanStack Table + virtual). Assume tables can have thousands of columns.
- Tests: Vitest with Testing Library for components (`*.test.tsx` next to the screen), and Playwright
  for flows (`ui/e2e/`). Mock the API with MSW.

## 4. Database and migrations

- Migrations live in `migrations/` as numbered, **reversible** pairs:
  `NNNN_description.up.sql` and `NNNN_description.down.sql`. The local Postgres in
  `deploy/docker-compose.yml` mounts each `*.up.sql` file into `/docker-entrypoint-initdb.d/` in
  lexical order and applies them on first start (when adding a new migration, also mount it in
  `deploy/docker-compose.yml` and recreate an existing `postgres_data` volume with
  `docker compose -f deploy/docker-compose.yml down -v`).
- The server reaches storage through the `MetadataStore` trait. Today it runs on `InMemoryStore`; the
  Postgres store implements the same trait and must pass the same API tests.
- When the Postgres store lands: use compile-time-checked `sqlx::query!` macros and commit the
  offline data (`.sqlx/`).
- Never put data, secrets or environment-specific values in migrations.
- Policy versions, approvals and audit rows are append-only. No `UPDATE` or `DELETE` on them outside
  retention jobs. The audit log is hash-chained; `unbak verify --audit-file` checks it.
- The metadata schema is owned by the `control-plane` role. Other areas request migrations through it.

## 5. Commits, PRs and docs

- Conventional Commits in PR titles (`feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`,
  `chore`), with the crate or area as scope, for example `fix(source-mssql-bak): …`. PRs are
  squash-merged, so the title becomes the commit.
- DCO sign-off on every commit (`git commit -s`).
- Keep a PR to one change and inside one area's owned paths (see `.claude/agents/` and
  [plan/05-subagents.md](plan/05-subagents.md)). Cross-area changes go in separate PRs.
- A behaviour change updates the relevant doc in the same PR: `docs/plan/`, a crate README,
  `docs/formats/`, `deploy/README.md`, or [DEVELOPMENT.md](DEVELOPMENT.md) if setup or run steps change.
- Architecture decisions get an ADR (`docs/adr/NNNN-title.md`: context, decision, consequences).
- The deck is generated: edit `docs/deck/source/` and run `python3 docs/deck/build.py`. CI checks the built file is up to date.
- Relative Markdown links must resolve (CI runs `lychee --offline`).
- The repository uses **SHA-256 object IDs**. Any new GitHub workflow must set
  `GIT_DEFAULT_HASH: sha256` (see [ci.md](ci.md)).
