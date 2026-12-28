# Clean-Room Format Specifications

This directory documents the binary formats decoded by `unbak` source connectors.

All format notes follow **ADR 0007 (Clean-Room Licensing)**:
- Derived exclusively from public vendor specifications (Microsoft Open Specifications, Microsoft
  Tape Format 1.0, Microsoft SQL Server Storage Engine documentation) and byte-level inspection of
  our own synthetic factory backups (`testdata/factory/`).
- Never copied or translated from GPL or copyleft implementations.

## Documents

| Document | Scope | Implementing Crate |
|---|---|---|
| [mssql-bak-container.md](mssql-bak-container.md) | Uncompressed MTF 1.0 (`TAPE`) and compressed `MSSQLBAK` v2 container framing (XPRESS + SQL Server 2025 ZSTD), `MQDA` page streams, and seek index | `crates/source-mssql-bak` |
| [mssql-xpress.md](mssql-xpress.md) | `[MS-XCA]` §2.2 LZ77+Huffman (XPRESS) compression algorithm used by SQL Server backup compression | `crates/source-mssql-bak` |
| [mssql-page-record.md](mssql-page-record.md) | 8 KiB SQL Server page header, reverse slot array, fixed/variable record layout, IAM/PFS allocation pages, row-overflow/LOB fragments, system catalog tables, and wire type encodings | `crates/source-mssql-bak` |
| [mssql-row-compression.md](mssql-row-compression.md) | SQL Server `ROW` data-compression (`CD`) record format (`0x05` tag, 4-bit column descriptors, short/long regions, and compressed wire type encodings) | `crates/source-mssql-bak` |
| [mssql-page-compression.md](mssql-page-compression.md) | SQL Server `PAGE` data-compression (`CI` structure at slot 0, Anchor Record, Column Prefix matching, and Page Dictionary `0xB` symbol resolution) | `crates/source-mssql-bak` |
| [mssql-columnstore.md](mssql-columnstore.md) | SQL Server Columnstore segments (`CSSG`), dictionaries (`CSDC`), RLE/bit-packed bounded row-slice Arrow decoding, and `PartitionSpec::Columnstore` rowgroup partitioning *(decoder retained in-crate; not yet wired into `MssqlBakSource`)* | `crates/source-mssql-bak` |
| [postgres-pgoutput-wal-cdc.md](postgres-pgoutput-wal-cdc.md) | PostgreSQL logical replication (`pgoutput` v1) wire framing, `UnchangedToast` & PK-update/truncate rules, `SET TRANSACTION SNAPSHOT` initial snapshot binding, and single-slot LSN checkpoint semantics | `crates/source-postgres` |
