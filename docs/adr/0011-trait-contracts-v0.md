# ADR 0011 · Trait contracts v0, ByteBudget semantics and the canonical SQL Server type mapping

- Status: proposed (2026-12-06), accepted when the P0 gate reviews it

## Context
[02 §2.3](../plan/02-architecture.md#23-plugin-contracts-the-modularity-seam) sketched the plugin
traits, and the P0 gate requires them reviewed and frozen at v0. Workstreams W0.2 (backup factory
and oracle) and W0.3 (decoder spike) build in parallel and must agree, cell for cell, on how SQL
Server types become Arrow. [ADR 0010](0010-distributed-runs.md) requires the contracts to be
partition-aware from v0, and [ADR 0006](0006-deny-by-default.md) requires projection pushdown.

## Decision

### Crates
- `unbak-types` (leaf crate): `LogicalType`, `NativeType`, the `TypeMapper` trait, the
  `TypeMapperRegistry` and the canonical `mssql` mapper.
- `unbak-core` (depends on `unbak-types`): `Source`, `Sink`, `Transform`, `KeyProvider`, the
  supporting types, `ByteBudget`, `Sensitive<T>`, typed errors and the `ConnectorRegistry`. It
  re-exports `TypeMapper`, `LogicalType`, `NativeType`, `arrow`, `async_trait` and
  `CancellationToken` so connectors build against the same versions.
- Arrow is `arrow` **60.2.0** with default features off; crates enable features locally.

### Trait shapes (v0)
All async methods use `#[async_trait]` (the traits are used as `dyn` objects in the registry) and
take a `Ctx`: run id, the worker's `ByteBudget`, a `CancellationToken`, an optional `KeyProvider`.

| Trait | Methods |
|---|---|
| `Source` | `kind`, `capabilities() -> SourceCaps`, `type_mapper`, `discover -> Catalog`, `sample(SampleRequest)` (default: unsupported), `plan(&Selection) -> ReadPlan`, `read(&Partition) -> SendableBatchStream` |
| `Sink` | `kind`, `type_mapper`, `prepare(&TargetSchema, WriteMode) -> StageHandle` (once), `write(&StageHandle, &Partition, SendableBatchStream) -> PartitionWrite` (per partition, concurrent), `commit(StageHandle, Vec<PartitionWrite>) -> CommitInfo` / `abort` (once) |
| `Transform` | `name`, `output_schema(&SchemaRef)`, `apply(RecordBatch) -> RecordBatch` (sync, deterministic) |
| `TypeMapper` | `system`, `to_logical(&NativeType)` (source side), `to_native(&LogicalType)` (sink side); the unused direction defaults to `Unsupported` |
| `KeyProvider` | `kind`, `key(&KeyId) -> KeyMaterial` (zeroized on drop, redacted, not `Clone`) |

Rules the types enforce:
- **Projection is mandatory.** `Projection` is non-empty, has no duplicates and has no "all
  columns" value. `Selection` is non-empty. Sources emit only projected columns, in projection order,
  with the schema in `ReadPlan::tables`. Row predicates are not in v0 (see open items).
- **Data-only partition ids.** `PartitionId` = SHA-256 of the length-prefixed (u64 little-endian)
  fields `"unbak.partition.v0"`, source kind, a table marker (`0x00`, or `0x01` + schema + name)
  and the source-defined descriptor bytes. The size hint is not part of the id. A pinned test vector
  guards it; changing it changes every sink file name and dedup token, so it needs an ADR.
- `ReadPlan` rejects duplicate partition ids; `PartitionWrite::check_unique` lets sinks reject
  duplicate writes at commit.
- `StageHandle.state` and `PartitionWrite.manifest` are sink-defined bytes that the control plane
  stores; they must not contain secrets or values.
- Errors are `thiserror` enums classified as `Data` (fail the partition), `Transient` (retry) or
  `Bug`. Messages name places, never values. `Error::arrow` discards Arrow's message because Arrow
  errors can quote cells.
- `Sensitive<T>` prints `<redacted>` in `Debug` and `Display` and has no serialization.
  `ConnectorConfig` keeps secrets (`Sensitive<Zeroizing<String>>`) apart from loggable options.

### Versioning rule
- `unbak_core::CONTRACT_VERSION` is `0`. While it is `0`, any change to a trait, a trait-facing
  type or the `PartitionId` derivation needs a new ADR and the architect's review, in its own PR.
- Additive changes (a new optional field with a default, a new trait method with a default body, a
  new `#[non_exhaustive]` enum variant) bump nothing but still need the ADR.
- Removing or changing a method, a field's meaning or the id derivation is breaking. From v1 on it
  bumps `CONTRACT_VERSION` and is announced in the changelog.

### ByteBudget semantics
- One budget per worker, `ByteBudget::new(capacity_bytes)`; clones share it.
- `acquire(bytes).await` waits; `try_acquire(bytes)` never waits; `acquire_cancellable(bytes, &token)`
  gives up when the token fires. Each returns a `BudgetPermit` that returns its bytes on drop
  (RAII), and can `split`, `release` part early, or `merge` with a permit of the same budget.
- **Bounded:** bytes held never exceed the capacity. A request above the capacity fails at once
  (`ExceedsCapacity`, class `Data`) instead of deadlocking. One request is at most `u32::MAX` bytes.
- **Fair:** FIFO. A large request at the head of the queue blocks smaller ones behind it, so it is
  never starved. Built on the Tokio semaphore, which is fair and cancellation-safe: dropping a
  pending `acquire` takes nothing.
- **No hidden buffering:** the budget queues waiting tasks, never data.
- **Metrics:** `stats()` gives capacity, bytes in use, peak (resettable per partition), and counts of
  acquisitions, waits and rejections. `close()` fails pending and future requests on shutdown.
- `CODING_GUIDELINES.md` says `ByteBudget::reserve`; read it as `acquire` / `try_acquire`.

### Canonical SQL Server mapping
Implemented by `unbak_types::mssql::MssqlTypeMapper`. The decoder and the oracle export both follow
it, and it is fixed for P0.

| SQL Server | Arrow |
|---|---|
| `int` / `bigint` / `smallint` | `Int32` / `Int64` / `Int16` |
| `tinyint` | `UInt8` |
| `bit` | `Boolean` |
| `decimal(p,s)`, `numeric(p,s)` (default 18,0) | `Decimal128(p,s)` |
| `money` / `smallmoney` | `Decimal128(19,4)` / `Decimal128(10,4)` |
| `float` / `real` | `Float64` / `Float32` (`float(1..=24)` is `real` in SQL Server, so `Float32`) |
| `date` | `Date32` |
| `time(n)` | `Time64(Nanosecond)` |
| `datetime2(n)`, `datetime`, `smalldatetime` | `Timestamp(Nanosecond, None)`; the value is SQL Server's own `CAST(x AS datetime2(7))` |
| `char`, `varchar`, `nchar`, `nvarchar` | `Utf8`, trailing pad preserved |
| `binary`, `varbinary` | `Binary` |
| `uniqueidentifier` | `FixedSizeBinary(16)`, SQL Server on-disk byte order, field metadata `unbak.logical_type = uuid(mssql)` |
| `NULL` (any type) | Arrow null |

P0 factory values for the timestamp types stay within years 1678–2261 (`mssql::P0_MIN_YEAR`,
`P0_MAX_YEAR`). Every other type, and the `(max)` forms, map to `Unsupported`.

## Open items
1. **Timestamp range.** `Timestamp(Nanosecond)` in an `i64` covers only about 1677-09-21 to
   2262-04-11, while `datetime2` covers 0001–9999. Options: `Timestamp(Microsecond)` (loses the
   100 ns digit of `datetime2(7)`), a struct of (days, ticks), or nanoseconds plus a range error.
   Decide before P1 data leaves the factory range.
2. **`datetimeoffset`.** Not in the P0 set. Likely `Timestamp(Nanosecond, "+00:00")` plus the
   original offset in a second column or field metadata.
3. **LOB and other types.** `varchar(max)`, `nvarchar(max)`, `varbinary(max)`, `text`, `ntext`,
   `image`, `xml`, `sql_variant`, CLR types, `rowversion`. `Utf8`/`Binary` (2 GiB offsets) versus
   `LargeUtf8`/`LargeBinary`, and how the budget bounds a single LOB value.
4. **UUID byte order.** The SQL Server order is not Arrow's `arrow.uuid` (RFC 4122), so it is
   tagged `uuid(mssql)`. Sinks that have a native UUID type must reorder bytes; whether the
   source should emit RFC order instead is open.
5. **Row predicates.** `Selection` has no predicate in v0. P1 adds a DataFusion physical-expression
   predicate and `SourceCaps::predicate_pushdown`.
6. **Key memory locking.** `KeyMaterial` zeroizes but does not `mlock`; `unbak-keys` (P1) adds that.
7. **Serialization of plan types.** `Partition`, `StageHandle` and `PartitionWrite` must be stored
   by the control plane; v0 keeps them dependency-free, and P1 adds a stable encoding.
8. **Async traits.** `#[async_trait]` boxes every call's future. Native `async fn` in traits is
   not object-safe yet; revisit when it is.

## Consequences
- Every source and sink compiles against one set of contracts; W0.2 and W0.3 compare outputs with
  the same type mapping.
- Deny-by-default holds in the type system: no empty or wildcard projection exists to pass.
- A slow sink throttles the readers through the budget, and peak use per partition is visible.
- Changing any contract costs an ADR, which is the point: connectors in other workstreams stay
  stable through P0 and P1.
