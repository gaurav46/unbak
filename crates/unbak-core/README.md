# unbak-core

Core runtime contracts for unbak: versioned plugin traits (`Source`, `Sink`, `Transform`,
`KeyProvider`, plus re-exported `TypeMapper`), bounded FIFO-fair memory accounting (`ByteBudget`),
redacting sensitive-value wrappers (`Sensitive<T>` / `SecretBytes`), deterministic partition
identity (`PartitionId`), canonical `ClassificationLabel` (with optional `serde` feature),
proleptic Gregorian civil calendar helpers (`calendar.rs`: `days_from_civil`, `civil_from_days`,
and `civil_from_unix_days`), and `ConnectorRegistry`.

## Invariants

- `#![forbid(unsafe_code)]`.
- Zero `unwrap()`, `expect()`, or `panic!` on any input-reachable path; checked arithmetic on all
  untrusted/budget math.
- **Data safety:** `Sensitive<T>` always formats as `<redacted>` in `Debug` and `Display`.
  `Error` messages carry identifiers, offsets, and counts — never row values or key material.
- **Deny by default (ADR 0006):** `Projection` is guaranteed non-empty by construction, and both
  `Selection` and `SampleRequest` require an explicit `Projection`.
- **Bounded memory:** `ByteBudget` enforces `in_use <= capacity` and `peak_in_use <= capacity` at
  all times, rejects requests exceeding `capacity` immediately (no deadlock), preserves FIFO
  fairness via `tokio::sync::Semaphore`, and releases permits cleanly on drop or cancellation.
- **Deterministic partitioning (ADR 0010):** `PartitionId` is a canonical length-prefixed SHA-256
  digest over data-only fields (`source_kind`, `Selection`, `PartitionSpec`), never wall-clock time
  or run/worker identifiers.
- **Canonical classification labels:** `ClassificationLabel` is the single source of truth for
  sensitivity labels and wire strings across `unbak-classify`, `unbak-policy`, and `unbak-server`.
  `serde` derives are gated behind the opt-in `serde` Cargo feature (`default = []`) so minimal
  connectors keep their dependency tree.
- **Post-commit SQL contract (`traits.rs`, `sink.rs`):** `Sink::execute_post_commit_sql` provides
  an additive default method (returning an unsupported `Error::Data` for sinks that do not override
  it) accepting `PostCommitSqlRequest` (`script_name`, `sql`, `timeout`, `commit_id`) and returning
  value-free `PostCommitSqlOutcome` (`summary`, `rows_affected`). `sanitize_sql_error` scrubs
  single-quoted SQL literals, control characters, and credential-bearing tokens and caps error
  summaries at `MAX_SANITIZED_SQL_ERROR_LEN` (`256` bytes).

## Owner

`architect` (`.claude/agents/architect.md`).
