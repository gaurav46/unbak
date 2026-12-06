# `source-mssql-bak`

Clean-room SQL Server `.bak` source connector for `unbak` implementing `unbak_core::Source`.

## Purpose

Decodes Microsoft SQL Server database backups (`.bak`) directly into Apache Arrow `RecordBatch`
streams without restoring the backup to a running SQL Server instance:

- **Container & MTF parser** (`container`, `mtf`): uncompressed MTF 1.0 (`TAPE`) backups and
  compressed `MSSQLBAK` v2 backups (algorithm 3 = XPRESS LZ77+Huffman), yielding 8 KiB SQL Server
  database pages from `MQDA` streams.
- **MS-XCA XPRESS decompressor** (`xpress`): clean-room `[MS-XCA]` §2.2 LZ77+Huffman decompressor
  with two-level lookup tables, checked bounds, and decompression-bomb caps.
- **Page & record decoder** (`page`, `record`, `record_cd`, `values`, `arrow_builder`): 8 KiB page
  headers, reverse slot arrays, uncompressed (`NONE`) and `ROW`-compressed (`CD`) data records,
  and all P0+P1 SQL Server types.
- **Row-overflow & in-row LOBs** (`lob`): 24-byte `RowOverflowPointer` and `InRowLobRoot`
  multi-chunk reassembly over `TextMix` (`3`) / `TextTree` (`4`) pages with cycle detection,
  bomb caps, `ByteBudget` reservation, and zero fetches for unselected columns.
- **Selective mode** (`selective`): `IAM` (`10`) and `PFS` (`11`) page filtering, `0x2c` seek-index
  chunk location, and selective compressed-chunk decompression skipping non-target chunks.
- **Fuzzy-backup measurement** (`fuzzy`): page-LSN span tracking (`min_lsn`, `max_lsn`) against
  boot page `dbi_checkptLSN` with per-table attribution for compliance reports.
- **Automatic catalog discovery** (`catalog`): discovers schemas, user tables, columns, primary
  keys, row counts, boot checkpoint LSN, and allocation units directly from SQL Server's internal
  system base tables (`sys.sysowners`, `sys.sysschobjs`, `sys.sysrowsets`, `sys.sysallocunits`,
  `sys.syscolpars`, `sys.sysrscols`, and boot page `(1:9)`).
- **`Source` contract** (`source`): `MssqlBakSource` implementing `unbak_core::Source` with
  mandatory projection pushdown (ADR 0006), deterministic `PartitionId` planning (ADR 0010),
  bounded `tokio::sync::mpsc` streaming with per-batch `ByteBudget` backpressure, and
  `CancellationToken` cooperation.

## Safety and Security Invariants

1. `#![forbid(unsafe_code)]` with `clippy::pedantic` enabled across the entire crate.
2. Clean-room implementation (ADR 0007): derived exclusively from Microsoft public specifications
   (`[MS-XCA]`, MTF 1.0, SQL Server Storage Engine documentation) and synthetic factory backups
   (see `docs/formats/`).
3. Every offset, length, and count read from untrusted input is validated using checked arithmetic
   (`checked_add`, `checked_mul`, `usize::try_from`) and `.get(a..b)` slicing — zero panics on
   corrupt or hostile input.
4. All loops driven by file input and all decompressed output sizes are strictly capped
   (decompression-bomb protection).
5. All data-scaled allocations acquire permits from `unbak_core::ByteBudget`.
6. Mandatory projection pushdown (ADR 0006): columns excluded from `Selection::projection` are
   never sliced, decoded, or allocated.
7. Row values are never formatted into errors, logs, or tracing fields.

## Owner

Agent role: `mssql-format` (`.claude/agents/mssql-format.md`).
