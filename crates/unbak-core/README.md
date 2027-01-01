# unbak-core

Core runtime contracts for unbak: versioned plugin traits (`Source`, `Sink`, `Transform`,
`KeyProvider`, plus re-exported `TypeMapper`), bounded FIFO-fair memory accounting (`ByteBudget`),
redacting sensitive-value wrappers (`Sensitive<T>` / `SecretBytes`), deterministic partition
identity (`PartitionId`), value-free partition checkpoint contracts (`checkpoint.rs`:
`CheckpointCursor`, `CheckpointTracker`, `PartitionCheckpoint`), structured failure origin
attribution (`FailureOrigin`), sink write modes (`WriteMode::Raw`, `WriteMode::Lake`,
`WriteMode::Incremental`, `WriteMode::FullRefreshAppend`) and destination naming helpers (`DestinationNamingConfig`,
`DestinationNamespaceMode`, `DestinationSinkKind`, `ResolvedDestination`,
`resolve_destination_target`), canonical `ClassificationLabel` (with optional `serde` feature), and
proleptic Gregorian civil calendar helpers (`calendar.rs`: `days_from_civil`, `civil_from_days`,
and `civil_from_unix_days`).

## Invariants

- `#![forbid(unsafe_code)]`.
- Zero `unwrap()`, `expect()`, or `panic!` on any input-reachable path; checked arithmetic on all
  untrusted/budget math.
- **Data safety:** `Sensitive<T>` always formats as `<redacted>` in `Debug` and `Display`.
  `Error` messages carry identifiers, offsets, and counts — never row values or key material.
  `FailureOrigin` (`error.rs`: `Source`, `Sink`, `Policy`, `Worker`, `ControlPlane`) attributes
  partition and pipeline failures to the responsible subsystem without exposing raw payloads.
- **Deny by default (ADR 0006):** `Projection` is guaranteed non-empty by construction, and both
  `Selection` and `SampleRequest` require an explicit `Projection`.
- **Bounded memory:** `ByteBudget` enforces `in_use <= capacity` and `peak_in_use <= capacity` at
  all times, rejects requests exceeding `capacity` immediately (no deadlock), preserves FIFO
  fairness via `tokio::sync::Semaphore`, and releases permits cleanly on drop or cancellation.
- **Deterministic partitioning (ADR 0010):** `PartitionId` is a canonical length-prefixed SHA-256
  digest over data-only fields (`source_kind`, `Selection`, `PartitionSpec`), never wall-clock time
  or run/worker identifiers.
- **Value-free partition checkpoints (`checkpoint.rs`):** `PartitionCheckpoint` records only
  structural `CheckpointCursor` positions (`KeyRangeOffset`, `PgCtid`, or `PgWalLsn { lsn: u64 }`),
  row/byte counters, and bounded staged artifact references (`MAX_CHECKPOINT_ARTIFACTS`,
  `MAX_CHECKPOINT_ARTIFACT_ID_LEN`, `MAX_CHECKPOINT_TOTAL_ARTIFACT_BYTES`).
  `PartitionCheckpoint::validate` rejects `PgWalLsn { lsn: 0 }` and `PgCtid { offset: 0, .. }`.
  `format_pg_lsn` and `parse_pg_lsn` (re-exported at the crate root) format and parse 64-bit
  PostgreSQL WAL LSNs in canonical `X/Y` hexadecimal notation. `CheckpointTracker` coordinates
  cursor advancement strictly after durable sink flushes so interrupted or reclaimed partitions
  resume without persisting raw row values or PII.
- **Sink write modes & destination naming (`sink.rs`):** `WriteMode::Incremental` uses
  lake-compatible schemas (`ReplacingMergeTree(_version)` in ClickHouse, appended Parquet snapshots
  in Iceberg) to append delta batches without overwriting prior committed rows.
  `DestinationNamingConfig` (`DestinationNamespaceMode::{DestinationDefined, SourceDefined, Custom}`
  with `${SOURCE_NAMESPACE}` interpolation via `SOURCE_NAMESPACE_TOKEN` and optional `table_prefix`)
  and `resolve_destination_target` validate and resolve `(namespace, table)` targets via
  `ResolvedDestination` while preserving legacy sink naming when unset.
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
