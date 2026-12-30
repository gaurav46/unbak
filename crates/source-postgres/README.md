# `source-postgres`

Clean-room PostgreSQL source connector for `unbak` implementing `unbak_core::Source` and
`unbak_types::TypeMapper` with zero modifications to `unbak-core` or `unbak-types` (Goal G5).

## Purpose

Streams governed, projected, filtered snapshots from PostgreSQL using `COPY (SELECT ...) TO STDOUT
(FORMAT binary)` directly into Apache Arrow `RecordBatch` streams:

- **Native-to-logical type mapper** (`type_mapper`): `PostgresTypeMapper` implementing
  `unbak_types::TypeMapper` (`kind() == "postgres"`), mapping PostgreSQL native types (`bool`,
  `int2`, `int4`, `int8`, `float4`, `float8`, `numeric(p, s)`,
  `text`/`varchar`/`bpchar`/`char`/`json`/`jsonb`/`xml` as `LogicalType::Utf8`,
  `bytea`, `uuid`, `date`, `time`, `timestamp`, `timestamptz`) and 1D PostgreSQL arrays (`[]`
  suffix and `_` internal prefix forms, rejecting multidimensional arrays) into
  `unbak_types::LogicalType` (including `LogicalType::List`).
- **Clean-room `PGCOPY` binary wire codec** (`copy_binary`): parses PostgreSQL's
  `PGCOPY\n\xff\r\n\0` binary wire format by default, including PostgreSQL's base-10000 `numeric`
  wire layout, PostgreSQL 2000-01-01 date/timestamp epoch conversion, RFC 4122 16-byte UUIDs, 1D
  binary array payloads decoded into Arrow `ListArray`s, `NULL` handling, and an incremental
  chunk-boundary-agnostic decoder (`PgCopyStreamDecoder`) that streams Arrow `RecordBatch`es as
  wire chunks arrive without buffering full partitions. The wire encoders (`encode_copy_binary`,
  `encode_copy_binary_batch`, and `encode_pg_numeric`) require `features = ["test-support"]` (or
  crate unit tests).
- **Injection-safe SQL query generator** (`query`): builds `COPY (SELECT <projected> FROM
  "schema"."table" WHERE <key_range> AND <predicate>) TO STDOUT (FORMAT binary)` with strict
  PostgreSQL identifier quoting (`"..."` doubling internal quotes), AST-validated predicate
  pushdown, and validated `CtidFilter` lower-bound predicates (`(ctid > '(block,offset)'::tid)`)
  for resuming `PartitionSpec::Streaming` partitions mid-table without re-reading prior heap tuples.
- **Partition-aware `Source` connector** (`source`): `PostgresSource` implementing
  `unbak_core::Source` (`kind() == "postgres"`) with deterministic key-range partitioning
  (`PartitionSpec::Range`), mid-partition checkpoint resumption via `stream_copy_with_checkpoint`
  (validating `PartitionCheckpoint` and resuming `PartitionSpec::Range` partitions from
  `CheckpointCursor::KeyRangeOffset` or `PartitionSpec::Streaming` partitions from
  `CheckpointCursor::PgCtid` via `CtidFilter`), a refreshable TTL catalog cache
  (`PostgresConfig::catalog_cache_ttl`, single-flight refresh, `BTreeMap` table lookup, and
  `PostgresSource::invalidate_catalog_cache`; a refresh only replaces the cached catalog if it began
  after the cached one did, and fetches that began before an invalidation are never cached),
  pluggable chunked `PostgresBackend` trait (`copy_to_stdout_stream`) for live drivers, per-batch
  `BudgetPermit` handoff over a bounded channel, and a deterministic streaming in-memory `PGCOPY`
  backend (`InMemoryPostgresBackend`) for offline testing, available only under the optional
  `test-support` feature (or crate unit tests).
- **Logical replication WAL CDC decoder (`wal_cdc`):** parses PostgreSQL `pgoutput` v1 logical
  replication messages via `decode_pgoutput_message` and builds `ByteBudget`-bounded Arrow
  `RecordBatch`es via `WalCdcBatchDecoder`, attaching synthetic `CDC_VERSION_COLUMN` (`_version`)
  and `CDC_IS_DELETED_COLUMN` (`_is_deleted`) metadata columns. `WalCdcBatchDecoder::push_message`
  decodes borrowed wire slices via `TupleColSpan` and `BorrowedTupleColumn` into reusable scratch
  buffers and Arrow builders to avoid per-row heap allocations. Exports `WalCdcConfig`,
  `WalPreflightReport` (whose `validate` method quotes publication names with
  `crate::query::quote_ident` in `CREATE PUBLICATION` remediation hints), `WalRunSummary`, and
  `WalSlotInfo` for LSN-checkpointed streaming and logical replication preflight checks. The
  `pgoutput` wire encoders (`encode_pgoutput_relation`, `encode_pgoutput_insert`,
  `encode_pgoutput_update`, and `encode_pgoutput_delete`) require `features = ["test-support"]`
  (or crate unit tests).

## Cargo Features

- `default = []`: enables the PostgreSQL `Source` connector, SQL query generator, type mapper, and
  streaming `PGCOPY` binary decoder with no test-only dependencies.
- `test-support = ["dep:arrow-select"]`: enables the optional `arrow-select` dependency and exports
  the `PGCOPY` wire encoders (`encode_copy_binary`, `encode_copy_binary_batch`,
  `encode_pg_numeric`), `pgoutput` wire encoders (`encode_pgoutput_relation`,
  `encode_pgoutput_insert`, `encode_pgoutput_update`, `encode_pgoutput_delete`), and
  `InMemoryPostgresBackend` for offline tests.

Downstream crates can enable `test-support` in `[dev-dependencies]`:

```toml
[dev-dependencies]
source-postgres = { path = "../source-postgres", features = ["test-support"] }
```

## Safety and Security Invariants

1. `#![forbid(unsafe_code)]` with `#![warn(clippy::pedantic)]` across the entire crate.
2. Every length, offset, and digit count read from `PGCOPY` wire bytes is validated with checked
   arithmetic (`checked_add`, `checked_mul`, `usize::try_from`) and `.get(a..b)` slicing — zero
   panics on corrupt or hostile input.
3. All per-field byte lengths, header extensions, `numeric` digit counts, and row counts are
   strictly capped (bomb protection).
4. Every data-scaled allocation acquires permits from `unbak_core::ByteBudget` and cooperates with
   `tokio_util::sync::CancellationToken`.
5. Mandatory projection pushdown and predicate pushdown (ADR 0006): unselected columns are never
   requested in the generated `COPY (SELECT ...)` query or materialized by the decoder.
6. Row predicates are parsed strictly into an AST validated against the discovered table schema
   before rendering PostgreSQL SQL — raw SQL injection payloads are rejected at plan/query time.
7. Row values are never formatted into errors, logs, or tracing fields.

## Owner

Agent role: `mssql-format` (`.claude/agents/mssql-format.md`).
