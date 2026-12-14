# ADR 0002 · Rust engine, Arrow as the interchange

- Status: accepted (2026-12-06)

## Context
The decoders parse untrusted, third-party files and must run in flat memory. Sources and sinks have to be pluggable.

## Decision
The engine is in Rust. Sources emit `arrow::RecordBatch` streams. Transforms (selection, row filters,
de-id) and sinks consume Arrow. Row predicates use DataFusion physical expressions. Sinks encode from
Arrow: ClickHouse Native (a near-copy from columnar data) and Parquet for Iceberg.

## Consequences
- One logical type system: `source → logical → Arrow → sink`, not N×M mappers.
- There is a small encoding cost compared with writing ClickHouse Native straight from decoder column
  builders. It is measured in P0, and a specialized fast path is allowed if it matters.
- No `unsafe` in decoder crates. Fuzz every decoder.

## Implementation status
The workspace uses Apache Arrow (`arrow-array`, `arrow-cast`, `arrow-ipc`, `arrow-schema`,
`arrow-select`) and `parquet` as the interchange layer, but row predicates do **not** depend on
`DataFusion`. Instead, `crates/unbak-policy/src/predicate.rs` implements a custom, safe
recursive-descent row-predicate parser and Arrow evaluator supporting comparisons, boolean logic,
`IS [NOT] NULL`, `[NOT] IN`, and ReDoS-safe `RLIKE`.
