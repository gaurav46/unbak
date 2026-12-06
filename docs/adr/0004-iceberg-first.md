# ADR 0004 · Iceberg first for the lake sink; DuckDB as reference reader

- Status: accepted (2026-12-06)

## Context
"DuckDB distributed" means open table-format tables on object storage that DuckDB (and other engines) can query.

## Decision
`sink-iceberg` uses iceberg-rust with Parquet (ZSTD), a REST catalog (the implementation is decided
in P2) and object storage (MinIO in dev). DuckDB `iceberg_scan` is part of the round-trip test suite.
`sink-delta` (delta-rs) is a later option behind the same lake-table abstraction.

## Consequences
- The maturity of iceberg-rust's write path is a risk (R7). An early P2 spike has a defined fallback.
