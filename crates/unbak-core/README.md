# unbak-core

The plugin trait contracts, the per-worker byte budget and the shared runtime types that every
connector and the worker build against.

**Owner:** `architect` (see `.claude/agents/architect.md`). Contract changes need a new ADR and land
in their own PR ([ADR 0011](../../docs/adr/0011-trait-contracts-v0.md)).

## What is here

| Item | Purpose |
|---|---|
| `Source` | `discover` → `Catalog`, `plan(Selection)` → `ReadPlan` of `Partition`s, `read(Partition)` → Arrow batches, optional `sample` |
| `Sink` | `prepare` once → `StageHandle`, `write` per partition → `PartitionWrite`, `commit` / `abort` once |
| `Transform` | `RecordBatch` → `RecordBatch` (de-id, filters, casts) |
| `TypeMapper` | re-exported from `unbak-types` |
| `KeyProvider` | unwrapped `KeyMaterial` (zeroized, redacted) by `KeyId` |
| `ConnectorRegistry` | source and sink factories by kind |
| `Ctx` | run id, `ByteBudget`, `CancellationToken`, optional `KeyProvider` |
| `ByteBudget` | bounded, fair, async byte allocator with RAII `BudgetPermit`s and peak metrics |
| `Sensitive<T>` | wrapper whose `Debug`/`Display` print `<redacted>` |
| `Error` | typed errors classified as `Data`, `Transient` or `Bug` |

## Invariants

- **Projection is mandatory.** `Projection` cannot be empty and has no "all columns" value. Sources
  decode and emit only projected columns, in projection order (ADR 0006).
- **Partitions are data-only.** `PartitionId` is SHA-256 over the source kind, table and
  descriptor, length-prefixed and domain-separated (`unbak.partition.v0`). The pinned test vector
  in `ids.rs` must not change without an ADR (ADR 0010).
- **Every data-sized allocation goes through `ByteBudget`.** Bytes held never exceed the capacity;
  waiters are served FIFO; permits return their bytes on drop (property-tested in
  `tests/budget_props.rs`).
- **No values in errors or logs.** `Error::arrow` drops Arrow's message because it can quote cells.
  `Sensitive`, `KeyMaterial` and `ConnectorConfig` secrets never print their contents.
- `#![forbid(unsafe_code)]`; checked or saturating arithmetic only.
