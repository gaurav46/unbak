# sink-clickhouse

ClickHouse destination connector for unbak implementing [`unbak_core::Sink`] and
[`unbak_types::TypeMapper`].

## Purpose

- **`ClickHouseTypeMapper` (`type_mapper.rs`):** maps all 20 canonical `LogicalType` variants into
  ClickHouse DDL types (`Bool`, `Int8..64`, `UInt8`, `Float32/64`, `Decimal(P, S)`, `String`,
  `FixedString(N)`, `Date32`, `DateTime64(6/9, 'UTC')`, `UUID`, `Nullable(...)`, and
  `Array(Nullable(...))` for 1D `LogicalType::List` without an outer `Nullable(...)` wrapper, since
  ClickHouse forbids `Nullable(Array(...))`), validates and backtick-quotes SQL identifiers, and
  generates `MergeTree()` for `WriteMode::Raw` and `WriteMode::FullRefreshAppend` (with nullable
  non-PK columns and no `_version` column for `WriteMode::FullRefreshAppend`), and
  `ReplacingMergeTree(_version)` (with nullable non-PK columns and `_version UInt64 DEFAULT 0` for
  both `WriteMode::Lake` and `WriteMode::Incremental`) table DDL.
- **Native Binary Encoder (`native.rs`):** pure-Rust encoder from Arrow `RecordBatch` to ClickHouse
  `FORMAT Native` wire blocks, including LEB128 varints, exact ClickHouse `Decimal32/64/128` byte
  widths, ClickHouse two-half little-endian `UUID` layout, and Arrow `ListArray` encoding for 1D
  `Array(Nullable(...))` columns.
- **Stage-and-Swap / Incremental Sink (`sink.rs`):** `ClickHouseSink` stages writes into
  `<db>.__unbak_stage_<run_id>_<table>`, offloads Native block preparation and encoding onto
  `tokio::task::spawn_blocking` while caching validated per-schema column metadata across batches
  with matching `SchemaRef` pointers, coalesces multiple encoded `FORMAT Native` blocks into each
  HTTP `INSERT` payload up to `min(target_insert_bytes, batch_budget_bytes)` (default
  `target_insert_bytes = 16 MiB`), pipelines up to `max_in_flight_flushes` (minimum `1`, default
  `2`) bounded HTTP `INSERT` requests in a `tokio::task::JoinSet`, tags each flushed payload with a
  deterministic `insert_deduplication_token=<partition_id>-<flush_idx>`, and resumes interrupted
  partitions via `CheckpointTracker` and `PartitionCheckpoint` (`ClickHouseSink::write` and
  `WriteTotals::from_checkpoint` restore `next_flush_idx`, `rows_written`, `bytes_written`, and
  completed flush tokens unless `was_fallback_reset()` is set). On `commit`, `WriteMode::Raw` and
  `WriteMode::Lake` swap once per run with atomic `EXCHANGE TABLES`, whereas
  `WriteMode::Incremental` appends staged rows into the target table via
  `INSERT INTO <db>.<target> ... SELECT ... FROM <db>.<stage>` (populating `_version` when not
  explicitly present in the staged columns), and `WriteMode::FullRefreshAppend` appends staged rows
  into the target table via `INSERT INTO <db>.<target> ... SELECT ... FROM <db>.<stage>` with query
  prefix `ch-full-refresh-append` (without `_version`), followed by staging cleanup.
- **Post-Commit SQL (`sink.rs`):** `ClickHouseSink::execute_post_commit_sql` is disabled by default
  and rejects execution unless `ClickHouseConfig::post_commit_sql_enabled` is `true`. When enabled,
  it splits multi-statement post-job SQL scripts and executes each statement sequentially against
  ClickHouse under `request.timeout` while observing `ctx.cancel()`, returning a value-free
  `PostCommitSqlOutcome`.

## Invariants

- `#![forbid(unsafe_code)]`; zero `unwrap()`, `expect()`, or `panic!` on library paths; checked
  arithmetic on all wire-size and counter calculations.
- **Bounded memory:** every encoded Native block pre-computes its exact byte length and reserves
  permits from `unbak_core::ByteBudget` covering the full allocated `Vec` capacity before appending
  to the coalesced payload buffer (`payload.capacity() <= permit.bytes() <= budget.capacity()`).
  When `flush_threshold < budget.capacity()`, `ClickHouseSink::write` acquires the full flush
  reservation atomically while holding zero permits (eliminating hold-and-wait deadlocks across
  concurrent partitions and bounded worker channels), releases any unused headroom above
  `body.capacity()` before the HTTP POST, and drops the remaining permit before starting the next
  flush (or on cancellation). When sharing a worker `ByteBudget` with an upstream bounded-channel
  producer (such as `WorkerRunner`), size
  `target_insert_bytes + (channel_capacity + 1) * max_batch_bytes <= worker_byte_budget` (the
  default `16 MiB + (8 + 1) * 4 MiB = 52 MiB <= 64 MiB` fits with 12 MiB headroom; set
  `target_insert_bytes = 1` for uncoalesced single-block inserts). `write` fails fast with a
  non-retryable `Error::InvalidInput` when `flush_threshold == budget.capacity()`, because reserving
  the whole budget up front waits forever on an upstream producer that still holds permits; a
  threshold above capacity uses incremental reservation instead.
- **Data safety:** passwords are stored in `Sensitive<Zeroizing<String>>` (redacted and zeroized on
  drop), validated for HTTP header syntax at sink construction without caching plaintext in
  unzeroized buffers, attached via transient sensitive `X-ClickHouse-User` / `X-ClickHouse-Key`
  headers per request with HTTP redirects disabled (`Policy::none()`), and never placed in URLs or
  logs. HTTP error handling logs only status codes and ClickHouse `X-ClickHouse-Exception-Code`
  headers — never raw response bodies that could quote row values.
- **Least privilege:** `ClickHouseConfig` separates `insert_credentials` (used by `write`),
  `commit_credentials` (used by `prepare`, `commit`, and `abort`, falling back to
  `insert_credentials` when unset), and `post_commit_credentials` (used by
  `execute_post_commit_sql`). When `insert_credentials` or `commit_credentials` is configured,
  `execute_post_commit_sql` requires dedicated `post_commit_credentials` and rejects fallback to
  `commit_credentials` or `insert_credentials`; when no credentials are configured at all,
  `credentials_for` returns `Ok(None)` for unauthenticated ClickHouse endpoints.
- **Idempotent retries:** deterministic flush boundaries and dedup tokens
  (`<partition_id>-<flush_idx>`) paired with `non_replicated_deduplication_window` prevent
  duplicates on retry.

## Owner

`sink-engineer` (`.claude/agents/sink-engineer.md`).
