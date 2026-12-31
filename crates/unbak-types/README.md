# unbak-types

Canonical logical type system for unbak (20 [`LogicalType`] variants, including 1D
[`LogicalType::List(Box<LogicalType>)`]), lossless conversion between [`LogicalType`] and Apache
Arrow [`arrow_schema::Field`] / [`arrow_schema::DataType`], and per-connector [`TypeMapper`]
implementations (avoiding N×M source-to-sink type mappers).

## Invariants

- `#![forbid(unsafe_code)]`.
- Zero `unwrap()`, `expect()`, or `panic!` on any input-reachable path.
- Lossless one-to-one round-trip between every valid [`LogicalType`] and an Arrow `Field`, using
  field metadata key `unbak.logical_type` to disambiguate semantic types that share an Arrow
  representation (such as `Uuid` over `FixedSizeBinary(16)`), and representing
  `LogicalType::List(Box<LogicalType>)` as Arrow `DataType::List` with a nullable `"item"` child
  field preserving element metadata.
- Decimal precision is bounded to `1..=38` with `0 <= scale <= precision`.
- List nesting depth is bounded to `MAX_LIST_DEPTH = 1` (1D arrays/lists only across sources,
  transforms, and sinks; nested lists are rejected).
- SQL Server `varchar(max)` and `nvarchar(max)` map to `LogicalType::Utf8`, and `varbinary(max)` to
  `LogicalType::Binary`.
- SQL Server `xml` maps to `LogicalType::Utf8` in `MssqlTypeMapper::to_logical`. Unsupported native
  types (including SQL Server `text`, `ntext`, `image`, `datetimeoffset`, `hierarchyid`,
  `geometry`, and `geography` in P0) fail explicitly with `TypeError::Unsupported` rather than
  silently coercing.
- Error messages include only type names and metadata bounds — never row data values.

## Owner

`architect` (`.claude/agents/architect.md`).
