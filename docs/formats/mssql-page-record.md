# SQL Server 8 KiB Page, Record, Catalog & P0 Wire Type Formats

## References

- Microsoft SQL Server Documentation: *Pages and Extents Architecture Guide* and *Data Types
  (Transact-SQL)* (public Microsoft documentation).
- Clean-room binary verification against synthetic SQL Server 2022 factory backups
  (`p0_none.bak`, `p0_xpress.bak`) and restore-based canonical oracles (`testdata/factory/oracle/`).

## 1. 8 KiB Database Page Layout (`page.rs`)

Every SQL Server database page is exactly `8192` bytes:
- `0..96`: 96-byte `PageHeader`
- `96..slot_array_start`: data records and free space
- `slot_array_start..8192`: reverse slot array (`m_slotCnt` little-endian `u16` offsets, where
  slot `i` resides at `8192 - 2 * (i + 1)`)

### 1.1 `PageHeader` Fields

| Offset | Size | Field | Notes |
|---|---|---|---|
| `0` | 1 | `m_headerVersion` (`u8`) | `1` |
| `1` | 1 | `m_type` (`u8`) | `1` = Data, `2` = Index, `10` = IAM, `13` = Boot, `15` = FileHeader |
| `2` | 1 | `m_typeFlagBits` (`u8`) | Type flags |
| `3` | 1 | `m_level` (`u8`) | `0` for leaf data pages |
| `4` | 2 | `m_flagBits` (`u16`) | Page flags |
| `6` | 2 | `m_indexId` (`u16`) | Upper 16 bits of `allocation_unit_id` |
| `8` | 6 | `m_prevPage` (`i32`, `i16`) | Previous page `(pageId, fileId)` |
| `14` | 2 | `pminlen` (`u16`) | Minimum fixed record length |
| `16` | 6 | `m_nextPage` (`i32`, `i16`) | Next page `(pageId, fileId)` |
| `22` | 2 | `m_slotCnt` (`u16`) | Number of reverse slot-array entries (`<= 4048`) |
| `24` | 4 | `m_objId` (`i32`) | Middle 32 bits of `allocation_unit_id` |
| `28` | 2 | `m_freeCnt` (`u16`) | Free bytes on page |
| `30` | 2 | `m_freeData` (`u16`) | Start of contiguous free space |
| `32` | 6 | `m_pageId` (`i32`, `i16`) | This page `(pageId, fileId)` |
| `40` | 10 | `m_lsn` (`u32`, `u32`, `u16`) | Last-modified LSN `(vlf_seq, block_offset, slot)` |

**Allocation Unit ID formula** (used to route data pages to tables independently of IAM chains):

```text
allocation_unit_id = (u64(m_indexId) << 48) | (u64(m_objId as u32) << 16)
```

## 2. Fixed + Variable Data Record Layout (`record.rs`)

Each slot points to a record bounded by `[slot_offset .. slot_array_start)`:

1. **Fixed header (4 bytes)**:
   - `+0`: `status_a` (`u8`):
     - Bits `1..=3` (`(status_a >> 1) & 0x07`): record type (`0` = Primary, `1` = Forwarded,
       `2` = ForwardingStub, `3` = Index, `4` = BlobFragment, `5..=7` = Ghost)
     - Bit `4` (`0x10`): has NULL bitmap
     - Bit `5` (`0x20`): has variable-length columns
   - `+1`: `status_b` (`u8`)
   - `+2..4`: `fixed_len` (`u16` LE, `>= 4`)
2. **Fixed-length column payloads**: bytes `[4 .. fixed_len)`. Fixed columns reside at their
   catalog `leaf_offset` (`>= 4`).
3. **Optional NULL bitmap** (when `status_a & 0x10 != 0`):
   - `num_cols: u16` LE
   - `ceil(num_cols / 8)` bytes; 1-based `leaf_null_bit` tests bit `(leaf_null_bit - 1) % 8` of
     byte `(leaf_null_bit - 1) / 8`.
4. **Optional variable-length column offset array** (when `status_a & 0x20 != 0`):
   - `var_col_count: u16` LE
   - `var_col_count` `u16` LE end offsets relative to record start; bit 15 (`0x8000`) flags a
     complex (row-overflow/LOB) entry; bits `0..=14` give the end offset.
   - Variable column `k` (`k = (-leaf_offset) - 1`) spans `[prev_end .. cur_end)`, where
     `prev_end` for `k == 0` is the byte immediately after the offset array.

To enforce **mandatory projection pushdown (ADR 0006)**, `ParsedRecord` never allocates per-row
vectors and slices only the fixed or variable column indices present in `Selection::projection`.

## 3. Automatic System Catalog Discovery (`catalog.rs`)

`discover_catalog` reconstructs schemas, tables, columns, primary keys, row counts, and physical
offsets directly from SQL Server's internal system base tables:

| Internal Base Table | `(m_objId, m_indexId)` | Key Fields Decoded |
|---|---|---|
| Boot page `(1:9)` | `m_type = 13` | `dbi_dbname` (UTF-16LE at slot 0 `+52`, 256 B) |
| `sys.sysowners` | `(27, 1)` | `id` (`+4`, `i32`), `name` (`var[0]`, UTF-16LE) |
| `sys.sysschobjs` | `(34, 1)` | `id` (`+4`, `i32`), `nsid` (`+8`, `i32`), `nsclass` (`+12`, `u8`), `status` (`+13`, `i32`), `type` (`+17`, `[u8; 2]` == `b"U "`), `name` (`var[0]`, UTF-16LE) |
| `sys.sysrowsets` | `(5, 0)` | `rowsetid` / `hobt_id` (`+4`, `u64`), `idmajor` (`+13`, `i32`), `idminor` (`+17`, `i32` in `{0, 1}`), `rcrows` (`+31`, `i64`) |
| `sys.sysallocunits` | `(7, 0)` | `auid` (`+4`, `u64`), `type` (`+12`, `u8` == `1` `IN_ROW_DATA`), `ownerid` (`+13`, `u64`), `pcdata` (`+53`, `i64`) |
| `sys.syscolpars` | `(41, 1)` | `id` (`+4`, `i32`), `number` (`+8`, `i16` == `0`), `colid` (`+10`, `i32`), `xtype` (`+14`, `u8`), `length` (`+19`, `i16`), `prec` (`+21`, `u8`), `scale` (`+22`, `u8`), `status` (`+27`, `u32`; bit 0 = NOT NULL), `name` (`var[0]`, UTF-16LE) |
| `sys.sysrscols` | `(3, 0)` | `rsid` (`+4`, `u64`), `hbcolid` (`+16`, `i32`), `ordkey` (`+36`, `u16`), `leaf_offset` (`+44`, `i16`), `leaf_null_bit` (`+48`, `u16`), `leaf_bit_position` (`+52`, `u16`) |

## 4. P0 SQL Server Wire Type Encodings (`values.rs`)

All 24 P0 SQL Server types verified byte-exact against SQL Server 2022 restore oracles:

| SQL Type (`xtype`) | Wire Layout (little-endian unless noted) | Canonical Arrow / Logical Type |
|---|---|---|
| `bit` (`104`) | 1 byte shared across up to 8 `bit` columns; bit `(byte >> leaf_bit_position) & 1` | `Boolean` |
| `tinyint` (`48`) | 1-byte `u8` | `UInt8` |
| `smallint` (`52`) | 2-byte `i16` LE | `Int16` |
| `int` (`56`) | 4-byte `i32` LE | `Int32` |
| `bigint` (`127`) | 8-byte `i64` LE | `Int64` |
| `real` (`59`) | 4-byte IEEE-754 `f32` LE | `Float32` |
| `float` (`62`) | 8-byte IEEE-754 `f64` LE | `Float64` |
| `decimal` (`106`) / `numeric` (`108`) | 1 sign byte (`1` = `+`, `0` = `-`) + 4/8/12/16-byte LE unsigned magnitude | `Decimal128(p, s)` |
| `money` (`60`) | 8-byte `i64` LE scaled by `10^-4` | `Decimal128(19, 4)` |
| `smallmoney` (`122`) | 4-byte `i32` LE scaled by `10^-4` | `Decimal128(10, 4)` |
| `char` (`175`) / `varchar` (`167`) | Single-byte CP1252 (ASCII fast path); `char` retains fixed trailing spaces | `Utf8` |
| `nchar` (`239`) / `nvarchar` (`231`) | UTF-16LE code units (including surrogate pairs); `nchar` retains fixed trailing spaces | `Utf8` |
| `binary` (`173`) / `varbinary` (`165`) | Raw bytes | `FixedSizeBinary(n)` / `Binary` |
| `uniqueidentifier` (`36`) | 16-byte mixed-endian GUID (`u32` LE, `u16` LE, `u16` LE, 8 B BE) -> RFC 4122 BE | `FixedSizeBinary(16)` + `unbak.logical_type=uuid` |
| `date` (`40`) | 3-byte LE unsigned days since `0001-01-01` (`- 719_162` for Unix epoch) | `Date32` |
| `time(p)` (`41`) | 3/4/5-byte LE unsigned ticks at `10^-p` s (`* 10^(9-p)` ns) | `Time64(Nanosecond)` |
| `datetime` (`61`) | 4-byte `i32` LE ticks (`1/300` s; `ms = (ticks * 1000 + 150) / 300`) + 4-byte `i32` LE days since `1900-01-01` (`- 25_567`) | `Timestamp(Microsecond, None)` |
| `smalldatetime` (`58`) | 2-byte `u16` LE minutes + 2-byte `u16` LE days since `1900-01-01` (`- 25_567`) | `Timestamp(Microsecond, None)` |
| `datetime2(p)` (`42`) | 3/4/5-byte LE ticks (`10^-p` s) + 3-byte LE days since `0001-01-01` (`- 719_162`) | `Timestamp(Microsecond, None)` (`p <= 6`) / `Timestamp(Nanosecond, None)` (`p == 7`) |

## 5. Allocation Map Pages (`selective.rs`)

### 5.1 Index Allocation Map (`IAM`, `m_type = 10`)

Verified against synthetic SQL Server 2022 factory backups (`p0_none.bak`, `p0_xpress.bak`):

- **Header (`0..96`)**: `m_type = 10`, `allocation_unit_id` computed from `(m_indexId, m_objId)`,
  and `m_nextPage` linking to the next IAM page for multi-GAM-interval files.
- **Slot 0 (94-byte IAM header record)**:
  - `+40..46`: `start_pg` (`page_id: i32` LE, `file_id: i16` LE) — base page of the ~4 GiB GAM
    interval covered by this IAM page.
  - `+46..94`: 8 single-page mixed-extent slots (`8 × (page_id: i32 LE, file_id: i16 LE)`).
- **Slot 1 (Extent allocation bitmap)**:
  - `+0..4`: 4-byte fixed record header (`fixed_len = 7992`).
  - `+4..7992`: 7988-byte extent bitmap (`63,904` uniform extents = `511,232` pages). Bit `e` marks
    pages `[start_page + e * 8 .. start_page + e * 8 + 8)` allocated to this allocation unit.

### 5.2 Page Free Space (`PFS`, `m_type = 11`)

Located at `(file_id:1)` and every `8088` pages thereafter:

- **Slot 0 (`fixed_len = 8092`)**: 4-byte record header followed by `8088` 1-byte per-page status
  entries covering `[start_page .. start_page + 8088)` (`start_page = 0` for page 1):
  - Bit `6` (`0x40`): page is allocated
  - Bit `5` (`0x20`): page belongs to a mixed extent
  - Bit `4` (`0x10`): page is an IAM page
  - Bit `3` (`0x08`): page contains ghost records
  - Bits `0..=2`: page fullness category

## 6. Row-Overflow & In-Row LOB Pointers (`lob.rs`)

When bit 15 (`0x8000`) is set on a variable-length or `CD` long-region offset entry, the inline
column slice carries a complex pointer:

- **`RowOverflowPointer` (`pointer_type = 0x02`, 24 bytes)**:
  - `+0`: `0x02`, `+1`: `level`, `+3`: `update_seq`, `+4..8`: `timestamp: u32` LE,
    `+12..16`: `length: u32` LE, `+16..20`: `page_id: i32` LE, `+20..22`: `file_id: i16` LE,
    `+22..24`: `slot: u16` LE.
- **`InRowLobRoot` (`pointer_type = 0x04`)**:
  - 12-byte header (`type`, `level`, `timestamp`, `cur_links`, `max_links`) followed by `cur_links`
    12-byte child links `(size: u32 LE, page_id: i32 LE, file_id: i16 LE, slot: u16 LE)`.
- **`BlobFragment` records on `TextMix` (`m_type = 3`) and `TextTree` (`m_type = 4`) pages**:
  - 14-byte header (`status_a`, `status_b`, `length: u16 LE`, `blob_id: u64 LE`, `blob_type: u16 LE`)
    where `blob_type = 0` (`SmallRoot`), `2` (`Internal`), `3` (`Data`), `5` (`LargeRoot`).

## 7. Boot Page Checkpoint LSN (`fuzzy.rs`)

On Boot page `(1:9)` (`m_type = 13`), `dbi_checkptLSN` resides at slot 0 offset `+348..358`
(`vlf_seq: u32 LE`, `block_offset: u32 LE`, `slot_number: u16 LE`). Any database page whose header
`m_lsn > dbi_checkptLSN` was modified concurrently during the online backup window.
