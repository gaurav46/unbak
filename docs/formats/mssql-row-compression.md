# SQL Server `ROW` Data Compression (`CD` Record Format)

> **Not used for real backups yet.** This layout has only been tested with hand-built pages, and
> compressed tables written by SQL Server do not match it. `MssqlBakSource` therefore refuses to plan
> or read tables with `ROW`, `PAGE` or columnstore compression, and returns an empty sample for them.

## References

- Microsoft SQL Server Documentation: *Row Compression Implementation* (`Data Compression` — Storage
  Engine architecture, public Microsoft documentation).
- Microsoft SQL Server Documentation: *Pages and Extents Architecture Guide* (public Microsoft
  documentation).
- Clean-room implementation in `crates/source-mssql-bak/src/record_cd.rs` (ADR 0007).

## 1. Record Identification

Uncompressed SQL Server data records (`record.rs`) always carry bit `0` equal to `0` in their
Status A byte (`+0`). In contrast, `ROW`-compressed (Column Descriptor / `CD`) records begin with a
1-byte CD record header whose low 3 bits carry format tag `0x05`:

| Header Bit(s) | Mask | Meaning |
|---|---|---|
| `0..=2` | `0x07` | Format tag `0x05` (`CD_TAG_PRIMARY`) |
| `3` | `0x08` | `CD_FLAG_HAS_LONG_DATA` — a Long Data Region follows the Short Data Region |
| `4` | `0x10` | `CD_FLAG_VERSIONING` — 14-byte row-versioning tag appended at record end |
| `5` | `0x20` | `CD_FLAG_FORWARDED` — forwarded heap record |
| `6` | `0x40` | `CD_FLAG_GHOST` — ghost (logically deleted) record; skipped during live scans |

## 2. Binary Layout of a `CD` Record

```text
+------------+---------------+--------------------+-------------------+---------------------+
| header(1B) | col_count(1-2)| CD nibble array    | Short Data Region | Optional Long Region|
+------------+---------------+--------------------+-------------------+---------------------+
```

1. **Header byte (`+0`)**: `u8` with `(header & 0x07) == 0x05`.
2. **Column count (`+1`)**:
   - If `(byte[1] & 0x80) == 0`: 1-byte column count (`0..=127`).
   - If `(byte[1] & 0x80) != 0`: 2-byte column count:
     `((u16::from(byte[1] & 0x7f)) << 8) | u16::from(byte[2])` (capped at `MAX_CD_COLUMNS = 4096`).
3. **4-bit CD Nibble Array (`ceil(num_columns / 2)` bytes)**:
   - Packed 2 descriptors per byte: even column `2k` occupies the low nibble (`byte[k] & 0x0f`),
     odd column `2k + 1` occupies the high nibble (`(byte[k] >> 4) & 0x0f`).
   - Nibble meanings:

| Nibble | Variant | Short Region Bytes | Semantics |
|---|---|---|---|
| `0x0` | `Null` | `0` | SQL `NULL` |
| `0x1` | `ShortZero` | `0` | Zero (`0` / `0.0`), `bit = false`, or empty string/binary |
| `0x2..=0x9` | `ShortLen(n - 1)` | `1..=8` (`0` for `bit`) | Inline value of `1..=8` bytes; for `bit`, `0x2` encodes `true` in `0` bytes |
| `0xA` | `Long` | `0` | Stored in the Long Data Region (`> 8` bytes or complex LOB/row-overflow pointer) |
| `0xB` | `PageSymbol` | `0` (Long Region index) | `PAGE` compression page-dictionary symbol reference; accepted in `PAGE` context (`allow_page_symbols = true`) and resolved lazily via `page_compression.rs` for projected columns |
| `0xC..=0xF` | Invalid | — | Rejected with `BakError::InvalidRecord` |

4. **Short Data Region**:
   - Contiguous concatenation of short inline payloads for every non-`bit` column whose descriptor is
     in `0x2..=0x9`.
5. **Optional Long Data Region** (present when `header & 0x08 != 0`):
   - `long_col_count: u16` LE (must be `>=` the count of `0xA` descriptors).
   - `long_offsets: [u16 LE; long_col_count]`: end offsets relative to the start of the CD record.
     Bit 15 (`0x8000`) marks a **complex** column (24-byte `RowOverflowPointer` or `InRowLobRoot`),
     and bits `0..=14` (`& 0x7fff`) encode the end byte offset.
   - Long column `k` spans `[prev_end .. cur_end)`, where `prev_end` for `k == 0` is the byte
     immediately after the offset array.

## 3. Compressed Type Encodings (`record_cd.rs`)

| SQL Server Type | `ROW`-Compressed Wire Encoding |
|---|---|
| `bit` | Stored entirely in the 4-bit CD nibble: `0x0` = NULL, `0x1` = `false` (0 B), `0x2` = `true` (0 B) |
| `tinyint` | `0` -> `0x1` (0 B); `1..=255` -> `0x2` (1 B raw `u8`) |
| `smallint`, `int`, `bigint`, `smallmoney`, `money` | `0` -> `0x1` (0 B); non-zero -> `1..=8` B big-endian minimal-width signed integer with MSB of byte 0 flipped (`^ 0x80`) to preserve byte-comparison order |
| `real`, `float` | `0.0` -> `0x1` (0 B); trailing zero bytes stripped from IEEE-754 LE representation and restored on decode |
| `decimal`, `numeric` | `0` -> `0x1` (0 B); non-zero -> 1 sign byte (`0` = `-`, `1` = `+`) + `1..=16` B LE magnitude with trailing zero bytes stripped |
| `char(n)`, `varchar(n)` | CP1252 bytes; trailing ASCII spaces (`0x20`) stripped in `char(n)` are restored up to `n` chars on decode |
| `nchar(n)`, `nvarchar(n)` | UTF-16LE bytes; trailing Unicode spaces stripped in `nchar(n)` are restored up to `n` chars on decode |
| `binary(n)`, `varbinary(n)` | Raw bytes; trailing `0x00` bytes stripped in `binary(n)` are restored up to `n` bytes on decode |
| `uniqueidentifier` | All-zero UUID -> `0x1` (0 B); non-zero -> 16 B mixed-endian GUID in Long Data Region (`0xA`) |
| `date`, `time(p)`, `smalldatetime`, `datetime`, `datetime2(p)` | Epoch/zero -> `0x1` (0 B); trailing zero bytes stripped from standard LE representation and restored on decode |

## 4. Mandatory Projection Pushdown (ADR 0006)

`parse_cd_record_into` (`crates/source-mssql-bak/src/record_cd.rs`) makes a single pass over the 4-bit CD
nibble array during header parsing to precompute `col_offsets` (each column's Short Data Region byte
offset or Long Data Region index), so `ParsedCdRecordRef::column_value(col_idx)` performs **O(1)**
lookups for projected columns. Unselected columns are never decoded, and unselected `0xA` complex
pointers never trigger `LobPageStore` lookups.
