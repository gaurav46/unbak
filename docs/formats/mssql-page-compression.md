# SQL Server `PAGE` Data Compression (Anchor, Column Prefix & Page Dictionary)

> **Not used for real backups yet.** This layout has only been tested with hand-built pages, and
> compressed tables written by SQL Server do not match it. `MssqlBakSource` therefore refuses to plan
> or read tables with `ROW`, `PAGE` or columnstore compression, and returns an empty sample for them.

## References

- Microsoft SQL Server Documentation: *Page Compression Implementation* (`Data Compression` —
  Storage Engine architecture, public Microsoft documentation).
- Microsoft SQL Server Documentation: *Row Compression Implementation* (public Microsoft
  documentation).
- Microsoft SQL Server Documentation: *Pages and Extents Architecture Guide* (public Microsoft
  documentation).
- Clean-room implementation in `crates/source-mssql-bak/src/page_compression.rs` and
  `crates/source-mssql-bak/src/record_cd.rs` (ADR 0007).

## 1. Page Identification

A SQL Server leaf data page (`m_type == 1`, `m_level == 0`) compressed with `DATA_COMPRESSION = PAGE`
sets bit 14 (`0x4000`, `PAGE_FLAG_HAS_CI`) in `PageHeader::flag_bits` (`m_flagBits`).

On a `PAGE`-compressed data page:

- **Slot `0`** stores the page's **Compression Information (`CI`)** structure containing the
  optional **Anchor Record** (for Column Prefix compression) and optional **Page Dictionary**
  symbol table.
- **Slots `1..m_slotCnt`** store `ROW`-compressed (`CD`) data records (`0x05` tag) whose 4-bit
  Column Descriptor nibble array may include `0xB` (`PageSymbol`) descriptors resolved lazily
  against the page's `CI` structure.

## 2. Three-Stage `PAGE` Compression Pipeline

Per Microsoft's *Page Compression Implementation* documentation, SQL Server applies three stages
in order when compressing a data page:

1. **Row compression (`CD`)**: fixed-width values are reduced to minimal variable-width CD wire
   representations (see [mssql-row-compression.md](mssql-row-compression.md)).
2. **Column prefix compression**: for each column, a common prefix is captured into the page's
   **Anchor Record**; rows sharing `prefix_len` leading bytes with the anchor column store only
   `(prefix_len, suffix)`.
3. **Page dictionary compression**: repeated values (or prefix-compressed tokens) across any
   column on the page are deduplicated into the **Page Dictionary**, and row columns store
   compact symbol indices referencing dictionary entries.

Decompression reverses stages 3 -> 2 -> 1 per projected column only.

## 3. Compression Information (`CI`) Binary Layout (`slot 0`)

```text
+-------------+------------------+----------------------+
| CI Header   | Optional Anchor  | Optional Page        |
| (13 bytes)  | Record (CD 0x05) | Dictionary (offsets) |
+-------------+------------------+----------------------+
```

### 3.1 CI Fixed Header (`13` bytes, little-endian)

| Offset | Size | Field | Description |
|---|---|---|---|
| `+0` | 1 | `flags` | Low 3 bits (`& 0x07`) MUST equal `0x07` (`CI_TAG`); bit 3 (`0x08`) = `CI_FLAG_HAS_ANCHOR`; bit 4 (`0x10`) = `CI_FLAG_HAS_DICTIONARY` |
| `+1` | 2 | `ci_len` (`u16`) | Total CI structure byte length (`13 <= ci_len <= 8096`) |
| `+3` | 2 | `page_mod_count` (`u16`) | Page modification counter tracked by SQL Server |
| `+5` | 2 | `anchor_offset` (`u16`) | Byte offset of Anchor Record within CI (if `CI_FLAG_HAS_ANCHOR`) |
| `+7` | 2 | `anchor_len` (`u16`) | Byte length of Anchor Record within CI |
| `+9` | 2 | `dict_offset` (`u16`) | Byte offset of Page Dictionary within CI (if `CI_FLAG_HAS_DICTIONARY`) |
| `+11` | 2 | `dict_len` (`u16`) | Byte length of Page Dictionary within CI |

### 3.2 Anchor Record

Stored at `ci_bytes[anchor_offset .. anchor_offset + anchor_len]` as a standard `ROW`-compressed
(`CD`) record (`0x05` tag). The Anchor Record is parsed with `allow_page_symbols = false`,
structurally preventing recursive `0xB` symbol expansion.

### 3.3 Page Dictionary

Stored at `ci_bytes[dict_offset .. dict_offset + dict_len]`:

| Offset | Size | Field | Description |
|---|---|---|---|
| `+0` | 2 | `entry_count` (`u16`) | Number of dictionary symbols (capped at `MAX_PAGE_DICT_ENTRIES = 4096`) |
| `+2` | `2 * entry_count` | `end_offsets` (`[u16]`) | Monotonically non-decreasing end byte offsets relative to dictionary start (`>= 2 + 2 * entry_count`, `<= dict_len`) |
| `2 + 2 * entry_count` | variable | `symbol_data` | Contiguous symbol payload bytes |

Entry `i` spans `[prev_end .. end_offsets[i])` where `prev_end` for `i == 0` is
`2 + 2 * entry_count`.

## 4. `CD` `0xB` (`PageSymbol`) Resolution

In a `PAGE`-compressed `CD` record (`parse_cd_record_page_into`), a column with 4-bit CD nibble `0xB`
stores its symbol token in the Long Data Region (with bit 15 complex flag cleared). Byte `0` of
the symbol token identifies the resolution mode:

| Token Byte `0` | Layout | Resolution |
|---|---|---|
| `0x80..=0xFF` | `[0x80 \| idx]` (`1` B) | Compact 1-byte Page Dictionary literal lookup: `dict.entry(idx)` for `idx in 0..=127` |
| `0x01` (`PAGE_SYM_DICT_LITERAL`) | `[0x01, idx: u16 LE]` (`3` B) | Extended Page Dictionary literal lookup: `dict.entry(idx)` (`0..4096`) |
| `0x02` (`PAGE_SYM_ANCHOR_PREFIX`) | `[0x02, prefix_len: u16 LE, suffix...]` | Column Prefix match: `anchor_col[..prefix_len] \|\| suffix` |
| `0x03` (`PAGE_SYM_DICT_PREFIX`) | `[0x03, idx: u16 LE]` (`3` B) | Chained Dictionary + Prefix expansion: look up `dict.entry(idx)` as `[prefix_len: u16 LE, suffix...]` and expand `anchor_col[..prefix_len] \|\| suffix` |

## 5. Safety and Mandatory Projection Pushdown (ADR 0006)

- Every offset, dictionary index, and `prefix_len` is bounds-checked with checked arithmetic and
  `.get(a..b)` slicing.
- Expanded column length is capped at `MAX_PAGE_EXPANDED_COLUMN_BYTES = 8192`.
- `resolve_page_cd_column_ref` is invoked strictly for projected columns; unselected columns are never
  looked up in the Page Dictionary or prefix-expanded against the Anchor Record.
- Fuzz target: `fuzz/fuzz_targets/mssql_page_compression.rs`.
