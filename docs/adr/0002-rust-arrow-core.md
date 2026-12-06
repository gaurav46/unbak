# ADR 0002 · Rust engine, Arrow as the interchange

- Status: accepted (2026-12-06)

## Context
The decoders parse untrusted, payer-supplied files and must run in flat memory. Sources and sinks have to be pluggable.

## Decision
The engine is in Rust. Sources emit `arrow::RecordBatch` streams. Transforms (selection, row filters,
de-id) and sinks consume Arrow. Row predicates use DataFusion physical expressions. Sinks encode from
Arrow: ClickHouse Native (a near-copy from columnar data) and Parquet for Iceberg.

## Consequences
- One logical type system: `source → logical → Arrow → sink`, not N×M mappers.
- There is a small encoding cost compared with writing ClickHouse Native straight from decoder column
  builders. It is measured in P0, and a specialized fast path is allowed if it matters.
- No `unsafe` in decoder crates. Fuzz every decoder.
