# unbak-testkit

Shared test harness, canonical Arrow oracle fixtures, byte-exact typed `RecordBatch` comparator,
deterministic synthetic PHI generator, planted canary leak scanner, and backup factory cache
locators for unbak.

## Modules

- `oracle`: Loads canonical P0 oracle JSON files (`testdata/factory/oracle/*.oracle.json`) into
  `arrow_array::RecordBatch` values whose schemas match `unbak_types::MssqlTypeMapper`, and
  provides lossless Arrow IPC stream/file serialization and deserialization.
- `diff`: Byte-exact, cell-by-cell typed comparator (`compare_batches`, `compare_batch_slices`)
  verifying schema equality (including `unbak.logical_type` metadata), row counts, NULL bitmaps,
  and typed values across every Arrow type produced by `unbak-types`.
- `canary`: Loads `testdata/factory/oracle/canaries.json`, provides `CanaryScanner` to detect
  planted canary values in Arrow batches, byte slices, and log text, and provides
  `SyntheticPatientBatch` for deterministic synthetic healthcare fixtures.
- `factory`: Resolves the P0 backup factory cache directory (`$UNBAK_TESTDATA_CACHE/p0` or
  `~/.cache/unbak-testdata/p0`), verifies SHA-256 manifests, and hosts `#[ignore]` `smoke_*`
  integration checks for Docker-generated backup artifacts.

## Invariants

- `#![forbid(unsafe_code)]`.
- Zero `unwrap()`, `expect()`, or `panic!` on any library path; checked arithmetic for numeric,
  decimal, and temporal parsing.
- **Data safety (ADR 0009):**
  - Only 100% synthetic data is generated (SSA-invalid `900-xx-xxxx` SSNs and RFC 2606
    `@synthetic.invalid` emails).
  - `OracleDiff` reports only `(row_idx, column_name, reason)` and structural metadata — never
    raw row or cell values.
  - `CanaryRegistry` and `CanaryScanner` store canary values inside `unbak_core::Sensitive<String>`
    and `CanaryHit` / `CanaryLeakError` report only `(canary_id, location)` — never the canary
    value itself.
- Zero hardcoded usernames, hostnames, or internal paths.

## Owner

`test-factory` (`.claude/agents/test-factory.md`).
