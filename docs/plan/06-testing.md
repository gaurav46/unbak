# 6 · Testing strategy

All four layers you selected are in scope.

## 6.1 Backup test factory (the correctness oracle)

- **Generator:** Testcontainers SQL Server 2017, 2019, 2022 and 2025 (Linux images). A Rust or
  PowerShell-free T-SQL script set creates schemas covering every type in the type matrix, with edge
  values (NULL, min/max, empty, max-length LOBs, Unicode, surrogate pairs, datetimeoffset extremes)
  and synthetic PHI.
- **Cases:** a matrix over data compression (NONE/ROW/PAGE), backup compression (none/XPRESS/ZSTD),
  encryption (none/AES-256/TDE, then 3DES/AES-128/192), striping (1/4/16), full + differential,
  columnstore (P3), and sparse/LOB/row-overflow.
- **Oracle:** `RESTORE` into the same container, then export through the SQL Server client to a
  canonical Arrow IPC file. Decoded output is compared cell by cell with typed equality. A restore is
  never part of the product, only the test.
- **Fuzzy-backup cases:** a concurrent writer runs during `BACKUP`, so the factory can check that
  page-LSN measurement detects and reports the changes.
- **Artifacts:** small cases are committed via Git LFS. Large cases are generated in CI and cached by
  hash. Generated backups contain synthetic data only.

## 6.2 Unit, property and fuzz tests

- `proptest` for the de-id invariants:
  - `tokenize` is deterministic, and injective within a run for a given key, so FK joins are preserved.
  - Date shift keeps `b - a` for any two dates of the same entity.
  - Fakes are stable per entity and pass the format validators.
  - Lower-env policy validation rejects every `keep` on `phi.direct`.
- `proptest` for the type mapping: round-trip `mssql bytes → logical → Arrow → sink encoding → read back`.
- `cargo-fuzz` targets: container header, MTF/MSSQLBAK blocks, XPRESS, ZSTD frame wrapper, page
  header, record (fixed and variable), LOB chains, catalog rows, and the row-predicate parser. They
  run as smoke on PRs and as a long campaign nightly, and crashes become regression corpus entries.

## 6.3 Sink round-trip tests

- **ClickHouse:** Testcontainers ClickHouse at the supported versions. Insert, swap, read back and
  compare with the oracle. Retry and kill-mid-insert tests prove there are no duplicates (dedup tokens).
- **Iceberg:** an S3-compatible object store (RustFS, as in the Compose stack) plus a REST catalog
  container. Commit, then read with **DuckDB** (`iceberg_scan`) and one more engine, and compare
  row counts, checksums and the schema. Test concurrent commits and schema evolution on a new
  snapshot.

## 6.4 UI E2E and leak scans

- **Playwright** against the Compose stack: register a connection, discover, review classifications,
  author a policy, approve as a second user, dry run, run, open the compliance report.
- **Leak scanner** (`unbak-testkit`): runs the classifier's value profilers over every sink output
  of a lower-env run, plus an **exact-match canary check**. The factory plants unique canary PHI
  values in the source, and any canary found downstream fails the build.
- **Log and trace scan:** canaries must never appear in logs, traces, metrics labels or error messages.

## 6.5 Performance and memory

- Benchmarks with criterion for the decoders and encoders. Nightly end-to-end runs on 10/100 GB
  synthetic backups, tracking throughput, bytes read in selective mode, and peak RSS against
  `--memory-limit-bytes`.
- **Scale tests** for the 10 TB / 2 h target (G4): a nightly 1 TB run on N workers checks linear
  scaling, and a monthly 10 TB run on a sized cluster (cloud, torn down afterwards) checks the window.
  Chaos cases kill workers mid-partition and must finish with no duplicates and no lost rows.
- **Public CI:** the repo is open source, so PR CI runs on GitHub-hosted runners with factory data
  only. Scale tests run on a separate, credentialed runner.

## 6.6 CI layout (GitHub Actions)

| Trigger | Jobs |
|---|---|
| PR | fmt, clippy, unit/property, fuzz smoke (60 s/target), factory smoke set (SQL 2022, NONE/XPRESS), ClickHouse round-trip, UI lint/unit, Playwright smoke, cargo-deny/audit, leak scan on smoke outputs |
| Nightly | Full factory matrix, long fuzz, Iceberg + DuckDB, performance and memory, full Playwright |
| Release | All of the above, plus SBOM, container image signing and the compliance report sample |
