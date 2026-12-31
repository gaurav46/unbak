# `source-mssql-bak`

Clean-room SQL Server `.bak` source connector for `unbak` implementing `unbak_core::Source`.

## Purpose

Decodes Microsoft SQL Server database backups (`.bak`) directly into Apache Arrow `RecordBatch`
streams without restoring the backup to a running SQL Server instance:

- **Container & MTF parser** (`container`, `mtf`): uncompressed MTF 1.0 (`TAPE`) backups and
  compressed `MSSQLBAK` v2 backups (algorithm `3` = XPRESS LZ77+Huffman; algorithm `4` = SQL
  Server 2025 RFC 8878 ZSTD), yielding 8 KiB SQL Server database pages from `MQDA` streams.
- **MS-XCA XPRESS & RFC 8878 ZSTD decompressors** (`xpress`, `zstd_codec`): clean-room `[MS-XCA]`
  §2.2 LZ77+Huffman decompressor and pure-Rust `ruzstd` ZSTD decoder with checked bounds,
  `ByteBudget` reservation, and strict decompression-bomb caps (`MAX_XPRESS_CHUNK_OUTPUT`,
  `MAX_ZSTD_CHUNK_OUTPUT`).
- **Encryption status**: encrypted backup streams and TDE page decryption are not currently wired
  into `source-mssql-bak`; `MtfStreamParser` rejects streams with non-zero `encryption_algorithm`
  via `BakError::UnsupportedFeature`.
- **Page & record decoder** (`page`, `record`, `record_cd`, `page_compression`, `values`,
  `arrow_builder`): 8 KiB page headers, reverse slot arrays, uncompressed (`NONE`), `ROW` (`CD`),
  and `PAGE` (`CI` Anchor + Column Prefix + Page Dictionary `0xB`) data records, and all
  P0–P3 SQL Server types. Tables that use `ROW`, `PAGE` or columnstore compression are refused by
  `plan()` and `read()` and give an empty `sample()`, because the compressed decoders do not match
  what SQL Server writes yet.
- **Columnstore segments & dictionaries** (`columnstore`): clean-room `CSSG` / `CSDC` segment and
  dictionary reader supporting RLE and bit-packed encodings, decoded in bounded row slices under
  `ByteBudget` with deterministic `PartitionSpec::Columnstore` rowgroup partitioning. The module is
  retained in-crate for P3 wiring, while `MssqlBakSource::capabilities().columnstore` currently
  reports `false` and `MssqlBakSource::read()` rejects `PartitionSpec::Columnstore` until wired.
- **Row-overflow & in-row LOBs** (`lob`, `source`): 24-byte `RowOverflowPointer` and `InRowLobRoot`
  multi-chunk reassembly over `TextMix` (`3`) / `TextTree` (`4`) pages with cycle detection,
  bomb caps, `ByteBudget` reservation, zero fetches for unselected columns, and on-demand
  resolution via `LazyLobResolver` during both `sample()` and streaming `read()` using a bounded
  LRU page cache (`LobPageLruCache`) and pre-reserved `ByteBudget` permits.
- **Selective mode** (`selective`): `IAM` (`10`) and `PFS` (`11`) page filtering, `0x2c` seek-index
  chunk location, and selective compressed-chunk decompression skipping non-target chunks.
- **Fuzzy-backup measurement** (`fuzzy`): page-LSN span tracking (`min_lsn`, `max_lsn`) against
  boot page `dbi_checkptLSN` with per-table attribution for compliance reports.
- **Automatic catalog discovery** (`catalog`): discovers schemas, user tables, columns, primary
  keys, row counts, boot checkpoint LSN, and allocation units directly from SQL Server's internal
  system base tables (`sys.sysowners`, `sys.sysschobjs`, `sys.sysrowsets`, `sys.sysallocunits`,
  `sys.syscolpars`, `sys.sysrscols`, `sys.sysseobjvalues`, and boot page `(1:9)`). Columns that cannot
  be decoded are left out and listed in `DiscoveredBackup::skipped_columns`.
- **Random-access byte-range reader** (`reader`): `BakReadAt`, `BakReader`, and `SliceReader`
  providing safe positioned byte-range reads over local files, in-memory `Arc<[u8]>` buffers, and
  custom storage backends without `unsafe` code or `mmap`.
- **`Source` contract** (`source`): `MssqlBakSource` (including `MssqlBakSource::from_reader`
  accepting `Arc<dyn BakReadAt>` for positioned range reads without `unsafe` code or `mmap`)
  implementing `unbak_core::Source` with mandatory projection pushdown (ADR 0006), deterministic
  `PartitionId` planning (ADR 0010), indexed leaf data-page sampling and streaming `read()` with
  partition-local `LazyLobResolver` on-demand LOB resolution (bounded `LobPageLruCache` and
  pre-reserved `ByteBudget` permits), bounded `tokio::sync::mpsc` streaming with per-batch
  `ByteBudget` backpressure, and `CancellationToken` cooperation.

## Cargo Features

- `default = []`: enables the SQL Server `.bak` `Source` connector, container/MTF/page/columnstore
  decoders, catalog discovery, selective reader, and streaming fuzzy-LSN accumulator with no
  test-only exports.
- `test-support = []`: exports test-only helpers (`FuzzyLsnTracker`, `measure_fuzzy_backup`,
  `LobPageStore`, `ReassembledLob`, `PageSet`, `discover_catalog`, `iter_mqda_pages`,
  `extract_mqda_pages`, `coalesce_read_ranges`, and `chunks_overlapping_page`) for downstream
  integration tests and benches.

Downstream crates can enable `test-support` in `[dev-dependencies]`:

```toml
[dev-dependencies]
source-mssql-bak = { path = "../source-mssql-bak", features = ["test-support"] }
```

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
