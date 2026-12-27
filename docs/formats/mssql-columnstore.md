# SQL Server Columnstore Segments, Dictionaries & Rowgroup Partitioning

## References

- Microsoft SQL Server Documentation: *Columnstore Indexes: Overview & Architecture* (public
  Microsoft documentation).
- Microsoft SQL Server Documentation: *Columnstore Indexes — Data Loading Guidance* (rowgroup
  sizing up to `1,048,576` rows, column segments, primary/local dictionaries, min/max segment
  elimination).
- Clean-room implementation retained in `crates/source-mssql-bak/src/columnstore.rs` (ADR 0007).
  *(Not yet wired into `MssqlBakSource`; `MssqlBakSource::capabilities()` currently reports
  `columnstore: false` and `MssqlBakSource::read()` rejects `PartitionSpec::Columnstore`.)*

## 1. Logical Architecture

SQL Server stores columnstore tables as horizontal **rowgroups** (up to `MAX_ROWGROUP_ROWS =
1,048,576` rows per compressed rowgroup) partitioned vertically into one **column segment** per
column, optionally paired with a **primary/local dictionary**:

- **Independent column segments**: reading a subset of columns (ADR 0006 mandatory projection
  pushdown) parses and decodes ONLY the projected columns' segments and dictionaries.
- **Min/max metadata**: each segment header stores `(min_value, max_value)` for segment
  elimination.
- **Bounded row-slice decoding**: decoding a full 1,048,576-row rowgroup in one shot can exceed a
  worker's memory budget. `ColumnstoreSegment::decode_slice_to_arrow` decodes strictly
  `[start_row .. start_row + slice_rows)` into Apache Arrow arrays under `unbak_core::ByteBudget`.
- **Deterministic partitioning (ADR 0010)**: `RowgroupPartitionSpec` and
  `plan_rowgroup_partitions` group contiguous rowgroups into `PartitionSpec::Columnstore {
  start_rowgroup, end_rowgroup }` partitions whose `PartitionId` depends solely on data metadata.

## 2. Segment Binary Layout (`CSSG`, 56-byte Header)

All multi-byte integers are little-endian:

| Offset | Size | Field | Description |
|---|---|---|---|
| `+0` | 4 | `magic` | `b"CSSG"` |
| `+4` | 1 | `version` (`u8`) | Format version (`1`) |
| `+5` | 1 | `encoding_tag` (`u8`) | `1` = `ValueBitPacked`, `2` = `DictionaryBitPacked`, `3` = `ValueRle`, `4` = `DictionaryRle` |
| `+6` | 1 | `bit_width` (`u8`) | Bits per row for bit-packed encodings (`0..=64` for value, `0..=32` for dictionary) |
| `+7` | 1 | `flags` (`u8`) | Bit 0 (`0x01`) = `SEGMENT_FLAG_HAS_NULL_BITMAP` |
| `+8` | 4 | `segment_id` (`u32`) | Segment identifier |
| `+12` | 4 | `column_id` (`i32`) | 1-based SQL Server `column_id` |
| `+16` | 8 | `rowgroup_id` (`u64`) | Zero-based rowgroup identifier |
| `+24` | 4 | `row_count` (`u32`) | Logical row count (`<= MAX_ROWGROUP_ROWS = 1,048,576`) |
| `+28` | 8 | `base_value` (`i64`) | Signed base offset added to unsigned codes in value-encoded segments |
| `+36` | 8 | `min_value` (`i64`) | Segment minimum metadata |
| `+44` | 8 | `max_value` (`i64`) | Segment maximum metadata |
| `+52` | 4 | `payload_len` (`u32`) | Byte length of the encoded payload following the optional null bitmap |

### 2.1 Optional Validity / NULL Bitmap

Present when `flags & 0x01 != 0`, immediately following the 56-byte header (`ceil(row_count / 8)`
bytes, LSB-first: bit `1` = non-null, bit `0` = SQL `NULL`).

### 2.2 Encoded Payloads

1. **Bit-packed (`ValueBitPacked` = `1`, `DictionaryBitPacked` = `2`)**:
   - `row_count` tightly packed LSB-first unsigned integers of `bit_width` bits
     (`ceil(row_count * bit_width / 8)` bytes).
   - Slice decoding jumps directly to bit offset `start_row * bit_width` and unpacks only
     `slice_rows` codes.
2. **Run-Length Encoded (`ValueRle` = `3`, `DictionaryRle` = `4`)**:
   - `run_count: u32 LE` (capped at `MAX_RLE_RUNS = 1,048,576`), followed by `run_count` 12-byte
     records `(code: u64 LE, run_len: u32 LE)` where `run_len > 0` and
     `sum(run_len) == row_count`.
   - Slice decoding skips runs preceding `start_row` and expands only the intersection with
     `[start_row .. start_row + slice_rows)`.

## 3. Dictionary Binary Layout (`CSDC`, 12-byte Header)

| Offset | Size | Field | Description |
|---|---|---|---|
| `+0` | 4 | `magic` | `b"CSDC"` |
| `+4` | 1 | `version` (`u8`) | Format version (`1`) |
| `+5` | 1 | `value_kind` (`u8`) | `1` = `Int64`, `2` = `Float64`, `3` = `Utf8`, `4` = `Binary` |
| `+6` | 2 | `reserved` (`u16`) | `0` |
| `+8` | 4 | `entry_count` (`u32`) | Number of dictionary entries (`<= MAX_DICTIONARY_ENTRIES = 1,048,576`) |

- `Int64` / `Float64`: `entry_count` contiguous 8-byte little-endian values.
- `Utf8` / `Binary`: `entry_count` length-prefixed items `(byte_len: u32 LE, bytes[byte_len])`.
- Total dictionary byte size is capped at `MAX_DICTIONARY_BYTES = 64 MiB` and reserved through
  `ByteBudget` prior to allocation.
