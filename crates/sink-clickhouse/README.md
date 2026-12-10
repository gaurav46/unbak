# sink-clickhouse

ClickHouse destination connector for unbak implementing [`unbak_core::Sink`] and
[`unbak_types::TypeMapper`].

## Purpose

- **`ClickHouseTypeMapper` (`type_mapper.rs`):** maps all 19 canonical `LogicalType` variants into
  ClickHouse DDL types (`Bool`, `Int8..64`, `UInt8`, `Float32/64`, `Decimal(P, S)`, `String`,
  `FixedString(N)`, `Date32`, `DateTime64(6/9, 'UTC')`, `UUID`, and `Nullable(...)`), validates and
  backtick-quotes SQL identifiers, and generates `MergeTree()` (`WriteMode::Raw`) and
  `ReplacingMergeTree(_version)` (`WriteMode::Lake`) table DDL.
- **Native Binary Encoder (`native.rs`):** pure-Rust encoder from Arrow `RecordBatch` to ClickHouse
  `FORMAT Native` wire blocks, including LEB128 varints, exact ClickHouse `Decimal32/64/128` byte
  widths, and ClickHouse two-half little-endian `UUID` layout.
- **Stage-and-Swap Sink (`sink.rs`):** `ClickHouseSink` stages writes into
  `<db>.__unbak_stage_<run_id>_<table>`, coalesces multiple encoded `FORMAT Native` blocks into
  each HTTP `INSERT` payload up to `min(target_insert_bytes, batch_budget_bytes)` (default
  `target_insert_bytes = 32 MiB`), tags each flushed payload with a deterministic
  `insert_deduplication_token=<partition_id>-<flush_idx>`, and commits once per run with atomic
  `EXCHANGE TABLES` followed by staging cleanup.

## Invariants

- `#![forbid(unsafe_code)]`; zero `unwrap()`, `expect()`, or `panic!` on library paths; checked
  arithmetic on all wire-size and counter calculations.
- **Bounded memory:** every encoded Native block pre-computes its exact byte length and reserves
  permits from `unbak_core::ByteBudget` before appending to the coalesced payload buffer, holding
  all permits across the in-flight HTTP request and releasing them before acquiring permits for the
  next flush (or on cancellation). When sharing a worker `ByteBudget` with an upstream producer,
  size `target_insert_bytes + max_batch_bytes <= worker_byte_budget` (or set
  `target_insert_bytes = 1` for uncoalesced single-block inserts).
- **Data safety:** passwords are stored in `Sensitive<Zeroizing<String>>` (redacted and zeroized on
  drop), validated for HTTP header syntax at sink construction without caching plaintext in
  unzeroized buffers, attached via transient sensitive `X-ClickHouse-User` / `X-ClickHouse-Key`
  headers per request with HTTP redirects disabled (`Policy::none()`), and never placed in URLs or
  logs. HTTP error handling logs only status codes and ClickHouse `X-ClickHouse-Exception-Code`
  headers — never raw response bodies that could quote row values.
- **Least privilege:** `ClickHouseConfig` separates `insert_credentials` (used by `write`) from
  `commit_credentials` (used by `prepare`, `commit`, and `abort`).
- **Idempotent retries:** deterministic flush boundaries and dedup tokens
  (`<partition_id>-<flush_idx>`) paired with `non_replicated_deduplication_window` prevent
  duplicates on retry.

## Owner

`sink-engineer` (`.claude/agents/sink-engineer.md`).
