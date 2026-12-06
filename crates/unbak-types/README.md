# unbak-types

The logical type system shared by every source, transform and sink, its one-to-one Arrow mapping,
and the per-connector `TypeMapper` registry.

**Owner:** `architect` (see `.claude/agents/architect.md`). Changes to `TypeMapper` or to the
canonical SQL Server mapping need an ADR ([ADR 0011](../../docs/adr/0011-trait-contracts-v0.md)).

## What is here

- `LogicalType`: what a value means, independent of any system. Each variant has exactly one Arrow
  `DataType` (`to_arrow`). `arrow_field` also writes the logical type into the field metadata
  (`unbak.logical_type`) so ambiguous Arrow types (a UUID in `FixedSizeBinary(16)`) round-trip.
- `NativeType`: a type as a connector's catalog declares it (`decimal(18,2)`, `nvarchar(50)`).
- `TypeMapper`: native ↔ logical, one implementation per type system. Sources implement
  `to_logical`, sinks implement `to_native`.
- `TypeMapperRegistry`: mappers by system name; `with_builtins()` registers `mssql`.
- `mssql::MssqlTypeMapper`: the **canonical SQL Server mapping** that the `.bak` decoder and the
  backup factory's oracle both follow. The table is in the module docs and in ADR 0011.

## Invariants

- Mapping is deny-by-default: an unknown or out-of-scope type is `TypeError::Unsupported`, never a
  silent fallback to text or bytes.
- Every `LogicalType` that passes `validate()` round-trips through `arrow_field` /
  `from_arrow_field` (property-tested).
- Type names and parameters are metadata and may appear in errors; data values never do.
- No `unsafe`; no panics on any input (the SQL Server mapper is property-tested for totality).
