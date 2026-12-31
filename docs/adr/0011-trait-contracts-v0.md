# ADR 0011 · Plugin trait contracts v0, ByteBudget semantics, and canonical MSSQL type mapping

- Status: accepted (2026-12-06)
- Deciders: `architect`
- Related: [ADR 0002](0002-rust-arrow-core.md), [ADR 0006](0006-deny-by-default.md), [ADR 0008](0008-keys-in-metadata-db.md), [ADR 0010](0010-distributed-runs.md)

## Context

Phase P0 workstreams (`source-mssql-bak`, `sink-clickhouse`, `unbak-testkit`) and subsequent P1–P4
crates (`unbak-policy`, `unbak-deid`, `unbak-keys`, `unbak-worker`, `sink-iceberg`, additional
sources) execute in parallel. Without a frozen, minimal v0 contract in `unbak-core` and
`unbak-types`, parallel workstreams drift on batch schemas, partition identity, memory accounting,
and error classification.

## Decision

### 1. Trait contracts v0 (`unbak-core` and `unbak-types`)

All plugin traits are `Send + Sync` and use Apache Arrow (`arrow_array::RecordBatch` /
`arrow_schema::SchemaRef`) as the sole data interchange format (ADR 0002):

- **`Source`** (`unbak_core::Source`):
  - `kind(&self) -> &'static str`
  - `discover(&self, ctx: &Ctx) -> Result<Catalog>`
  - `sample(&self, ctx: &Ctx, req: SampleRequest) -> Result<SendableBatchStream>`
  - `plan(&self, ctx: &Ctx, sel: &Selection) -> Result<ReadPlan>`
  - `read(&self, ctx: &Ctx, part: &Partition) -> Result<SendableBatchStream>`
  - `capabilities(&self) -> SourceCaps`
- **`Sink`** (`unbak_core::Sink`):
  - `kind(&self) -> &'static str`
  - `prepare(&self, ctx: &Ctx, schema: &TargetSchema, mode: WriteMode) -> Result<StageHandle>`
  - `write(&self, ctx: &Ctx, handle: &StageHandle, part: &Partition, batches: SendableBatchStream) -> Result<PartitionWrite>`
  - `commit(&self, ctx: &Ctx, handle: StageHandle, writes: Vec<PartitionWrite>) -> Result<CommitInfo>`
  - `abort(&self, ctx: &Ctx, handle: StageHandle) -> Result<()>`
  - `type_mapper(&self) -> &dyn TypeMapper`
- **`Transform`** (`unbak_core::Transform`):
  - `name(&self) -> &'static str` (static operator name for lineage and diagnostics, never row data)
  - `output_schema(&self, input: &SchemaRef) -> Result<SchemaRef>`
  - `apply(&self, batch: RecordBatch) -> Result<RecordBatch>`
- **`KeyProvider`** (`unbak_core::KeyProvider`):
  - `get_key(&self, key_id: &str) -> Result<SecretBytes>` where `SecretBytes(Zeroizing<Box<[u8]>>)`
    is a non-reallocating, zeroize-on-drop, `<redacted>`-formatting newtype exposing read-only
    slices via `expose_secret(&self) -> &[u8]` (no `Clone`, `PartialEq`, `expose_secret_mut`, or
    `into_inner`).
- **`TypeMapper`** (`unbak_types::TypeMapper`, re-exported from `unbak_core`):
  - `kind(&self) -> &'static str`
  - `to_logical(&self, native: &NativeType) -> Result<LogicalType, TypeError>`
  - `to_sink_ddl(&self, logical: &LogicalType, nullable: bool) -> Result<String, TypeError>`

Type mappers are wired directly in-process (`ConnectorRegistry`, `register_source`, and
`TypeMapperRegistry` were later removed; see Implementation Updates below).

### 2. Versioning and change rules

- The v0 contract is frozen at `0.1.0` for P0/P1.
- Any breaking signature or semantic change to `Source`, `Sink`, `Transform`, `KeyProvider`,
  `TypeMapper`, `PartitionId` canonical framing, or `ByteBudget` invariants requires a new ADR
  and `architect` review in its own PR before downstream crates adopt it.
- Additive, backward-compatible extensions (such as new `SourceCaps` fields with `Default::default()`
  or default trait methods) still require `architect` review.

### 3. Deny-by-default and data safety invariants

- `Projection` enforces a non-empty, deduplicated column list at construction time. Both
  `Selection` and `SampleRequest` require a `Projection`; unrestricted "select all" reads are
  unrepresentable.
- Sources must emit projected columns in exact `Projection::columns()` order and must never decode
  unselected columns (ADR 0006).
- `Sensitive<T>` wraps sensitive values (row values, samples, tokens) with `<redacted>` `Debug`
  and `Display` and omits `Clone`/`PartialEq`/`Eq`.
- `Error` classifies failures into `ErrorKind::{Data, Transient, Bug}` and carries only schema
  identifiers, bounds, or offsets — never row data. `Error::Arrow { context, kind }` scrubs
  underlying `ArrowError` payloads down to static variant kinds so parse/cast errors can never
  leak cell values.

### 4. Deterministic `PartitionId` framing (ADR 0010)

`PartitionId` is a 32-byte SHA-256 digest over length-prefixed canonical bytes with domain
separator `b"unbak:partition:v0\0"`, hashing only:
1. `source_kind`
2. `selection.table.{schema, name}`
3. `selection.projection.columns` (ordered)
4. `selection.row_predicate` (`0u8` or `1u8` + length-prefixed string)
5. `PartitionSpec` variant tag (`1` = `Streaming`, `2` = `Selective`, `3` = `Columnstore`, `4` = `Range`) and fixed-width big-endian integer bounds.

Wall-clock time, random UUIDs, `RunId`, and worker identity never enter `PartitionId`. Re-planning
the same input produces identical `PartitionId` values, and re-reading a partition produces
byte-identical Arrow output. `Sink::commit` rejects duplicate `PartitionId` entries with
`Error::DuplicatePartition`.

Pinned v0 reference vector (`source_kind = "mssql-bak"`, `dbo.orders`, projection
`["order_id", "total_cents"]`, predicate `Some("order_id > 0")`,
`Streaming { stripe: 0, start_block: 10, end_block: 20 }`):
`e1cdb3e06ace42a75cf54dcb6ea05d88a9cf2ef704a52ac7f28ecb65faac287a`.

### 5. `ByteBudget` semantics

- Backed by `tokio::sync::Semaphore` for strict FIFO fairness (large waiters cannot be starved by
  a stream of smaller acquisitions).
- Single-budget capacity is bounded by `MAX_BUDGET_CAPACITY = u32::MAX as usize` (~4 GiB) so every
  in-range request maps 1:1 to semaphore permits without chunked acquisition deadlocks.
- Any request with `bytes > capacity` fails immediately with `Error::BudgetExceeded`
  (`ErrorKind::Data`) rather than waiting forever.
- `BudgetPermit` is RAII with `split`, `release`, and same-budget `merge`. On drop, `in_use` is
  decremented *before* returning semaphore permits so `in_use <= capacity` and
  `peak_in_use <= capacity` hold strictly under concurrency.
- `acquire_cancellable` observes `CancellationToken`, and `close()` fails current and future
  waiters with `Error::BudgetClosed` without leaking permits.

### 6. Canonical LogicalType and P0 MSSQL type mapping

`LogicalType` (20 canonical variants) maps losslessly 1:1 to `arrow_schema::Field`, using field
metadata `unbak.logical_type = "uuid"` to disambiguate `LogicalType::Uuid` from
`LogicalType::FixedSizeBinary(16)`. `Decimal { precision, scale }` enforces `1 <= precision <= 38`
and `0 <= scale <= precision`. `LogicalType::List(Box<LogicalType>)` maps to Arrow `DataType::List`
with a nullable `"item"` child field preserving element metadata and enforces `MAX_LIST_DEPTH = 1`
(1D lists only across sources, transforms, and sinks).

Canonical P0 `MssqlTypeMapper` rules (case-insensitive, trimmed):

| SQL Server native type | `LogicalType` | Notes |
|---|---|---|
| `bit` | `Boolean` | |
| `tinyint` | `UInt8` | SQL Server `tinyint` is unsigned `0..=255` |
| `smallint` | `Int16` | |
| `int` | `Int32` | |
| `bigint` | `Int64` | |
| `real` | `Float32` | |
| `float` | `Float64` | |
| `decimal(p, s)` / `numeric(p, s)` | `Decimal { precision: p, scale: s }` | Defaults to `(18, 0)` when omitted; validated `1..=38`, `0..=p` |
| `money` | `Decimal { precision: 19, scale: 4 }` | Exact 8-byte scaled integer |
| `smallmoney` | `Decimal { precision: 10, scale: 4 }` | Exact 4-byte scaled integer |
| `char` / `varchar` / `nchar` / `nvarchar` | `Utf8` | Inline `max_length` in `1..=8000`; `-1` / `(max)` returns `Unsupported` |
| `binary(n)` | `FixedSizeBinary(n)` (or `Binary` if `max_length` omitted) | Inline `1..=8000` |
| `varbinary(n)` | `Binary` | Inline `1..=8000`; `-1` / `(max)` returns `Unsupported` |
| `uniqueidentifier` | `Uuid` | Arrow `FixedSizeBinary(16)` + `unbak.logical_type = "uuid"` |
| `date` | `Date32` | |
| `time(0..=7)` | `Time64Nanosecond` | Scale validated in `0..=7` |
| `datetime` / `smalldatetime` | `TimestampMicrosecond` | Preserves full year `1753..=9999` range |
| `datetime2(0..=6)` | `TimestampMicrosecond` | Scale validated in `0..=7` |
| `datetime2(7)` / `datetime2` | `TimestampNanosecond` | Preserves 100ns precision (see P1+ open items) |

Explicitly unsupported in P0 (`TypeError::Unsupported`): `datetimeoffset`, `xml`, `hierarchyid`,
`geometry`, `geography`, `varchar(max)`, `nvarchar(max)`, `varbinary(max)`, `text`, `ntext`,
`image`, and any unrecognized native type.

## Consequences

- Parallel P0/P1 workstreams compile against a single, stable trait and type boundary without
  inter-connector coupling.
- `unbak-core` and `unbak-types` depend only on modular Arrow crates (`arrow-schema`,
  `arrow-array`, and dev-only `arrow-ipc`, all with `default-features = false`) rather than the
  umbrella `arrow` crate, keeping the dependency tree minimal and `cargo-deny` clean.
- Any future contract evolution is gated through a follow-up ADR.

## Open items for P1+

- **`datetime2(7)` sentinel dates beyond year 2262:** `TimestampNanosecond` (`i64` ns since Unix
  epoch) covers `1677-09-21` to `2262-04-11`. Healthcare/enterprise tables sometimes store
  `9999-12-31` in `datetime2(7)` columns; P1 will decide whether to expose a policy-level
  microsecond coercion or range-clamp option.
- **LOB / `(max)` types (`LargeUtf8`, `LargeBinary`):** P1 adds in-row and row-overflow/LOB
  resolution in `source-mssql-bak` and enables `varchar(max)`, `nvarchar(max)`, `varbinary(max)`.
- **Budgets > 4 GiB per worker:** If P2 workers require a single `ByteBudget` exceeding `u32::MAX`
  bytes, introduce page/KiB granularity or a custom FIFO waiter queue behind the same API.
- **Incremental / CDC (`ChangeBatch`) and `Sink::merge`:** Deferred to P4 (`SourceCaps::incremental`
  is reserved in v0).
- **Sink-mode-aware DDL (`WriteMode` in `TypeMapper`):** P1/P2 `sink-clickhouse` and `sink-iceberg`
  may introduce a mode-specific DDL helper if `Raw` vs `Lake` nullability rules need richer options
  than `nullable: bool`.
- **`mlock`ed key buffers:** `unbak-keys` (P1) will back `KeyProvider` with envelope-encrypted
  secrets unwrapped into `mlock`ed zeroizing memory (ADR 0008).

## Implementation Updates

- **Additive `Sink::execute_post_commit_sql` default method (`unbak-core`):** added a
  backward-compatible default method
  `execute_post_commit_sql(&self, ctx: &Ctx, request: &PostCommitSqlRequest) -> Result<PostCommitSqlOutcome>`
  to `unbak_core::Sink` (`crates/unbak-core/src/traits.rs`) that returns an unsupported
  `Error::Data` by default for sinks that do not implement post-commit SQL. Companion types and
  sanitization helpers in `crates/unbak-core/src/sink.rs` define `PostCommitSqlRequest`,
  `PostCommitSqlOutcome`, `MAX_SANITIZED_SQL_ERROR_LEN` (`256` bytes), and `sanitize_sql_error`
  (scrubbing single-quoted SQL literals, control characters, and credential-bearing tokens before
  surfacing diagnostics).
- **Removed `ConnectorRegistry` (`unbak-core`, Wave 50):** Wave 50 (`4186ade`) removed
  `crates/unbak-core/src/registry.rs` (`ConnectorRegistry` and `register_source`) and its
  re-exports from `crates/unbak-core/src/lib.rs`, leaving connectors to be wired directly
  in-process.

- **Removed `TypeMapperRegistry` (`unbak-types`, Wave 55):** Wave 55 (#1157) removed the unused
  `TypeMapperRegistry` helper from `crates/unbak-types/src/mapper.rs` and its re-export from
  `crates/unbak-types/src/lib.rs`, leaving the five ADR-gated traits untouched.

- **Added `WriteMode::FullRefreshAppend` (`unbak-core`, pending architect sign-off):** added the
  `FullRefreshAppend` variant to the exhaustive `unbak_core::WriteMode` enum passed to
  `Sink::prepare` (`crates/unbak-core/src/sink.rs`) so cursorless tables and backup files can read
  the full source table on every run and append snapshot rows without overwriting prior history.
  `Sink` implementations handle `WriteMode::FullRefreshAppend` by creating non-deduplicating target
  tables (ClickHouse `MergeTree()` with nullable non-PK columns and no `_version`, committing via
  explicit-column `INSERT INTO target (cols...) SELECT cols... FROM stage`) or appending new
  lake-compatible snapshots (Iceberg with optional non-PK fields). Because `WriteMode` is not
  `#[non_exhaustive]`, this addendum tracks architect sign-off per Section 2.

