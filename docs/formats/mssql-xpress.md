# SQL Server Backup XPRESS Compression (`[MS-XCA]` LZ77+Huffman)

## References

- Microsoft Open Specifications `[MS-XCA]`: *Xpress Compression Algorithm*, Section 2.2
  ("LZ77+Huffman Decompression Algorithm"), public specification.
- Clean-room verification against SQL Server 2022 `BACKUP DATABASE ... WITH COMPRESSION` factory
  backup `p0_xpress.bak` (algorithm `3` in `MSSQLBAK` v2 header).

## 1. Chunk Structure

Each compressed chunk (`flags == 0x21`) inside `MSSQLBAK` v2 decompresses independently to up to
64 KiB (`65536` bytes; `uncomp_sectors * 512`), enabling parallel and partition-independent
decompression across workers (ADR 0010).

A compressed chunk payload consists of:

1. **256-byte Huffman Code-Length Table**: 512 4-bit unsigned code lengths (`0..=15`) packed two
   per byte:
   - Even symbol `2*i`: low nibble `byte & 0x0f`
   - Odd symbol `2*i + 1`: high nibble `byte >> 4`
   - Symbols `0..=255`: literal byte values
   - Symbols `256..=511`: LZ77 match tokens (`match_len_field = sym & 0x0f`,
     `offset_bits = (sym - 256) >> 4`)
2. **Interleaved Bitstream and Extra-Length Byte Stream** starting at byte offset `256`.

## 2. Canonical Huffman Code Assignment (`[MS-XCA]` §2.2.3)

Non-zero symbols are assigned canonical MSB-first prefix codes in strictly increasing order of
`(code_length, symbol_value)`. `source-mssql-bak` validates Kraft's inequality so over-subscribed
or empty code tables fail cleanly before decoding begins.

For throughput, `XpressHuffmanDecoder` builds a **two-level lookup table** inside reusable
zero-allocation scratch memory:
- **Primary table**: 11-bit direct index (`2048` entries = 4 KiB, L1-cache resident), resolving all
  codes of length `1..=11` in one lookup.
- **Secondary subtables**: 16-entry subtables (`15 - 11 = 4` remaining bits) populated lazily only
  for 11-bit prefixes that own codes of length `12..=15`.

## 3. Bitstream Refill Semantics (`[MS-XCA]` §2.2.4)

The decoder maintains a 32-bit MSB-first bit buffer `bitbuf` initialized from two little-endian
16-bit words (`w1 << 16 | w2`) read from `src[256..260]`, and a signed counter `extra_bits = 16`
tracking remaining bits in the lower 16-bit half.

Consuming `n` bits (`1..=15`):
1. `bitbuf <<= n`
2. `extra_bits -= n`
3. **Strictly when `extra_bits < 0`** (NOT `<= 0`): read the next 16-bit LE word `w` from
   `src[pos..]` (zero-padded at EOF), set `bitbuf |= u32::from(w) << (-extra_bits)`, and
   `extra_bits += 16`.

Refilling on `extra_bits == 0` is a classic interoperability bug because extended match-length
bytes share the same `pos` cursor and must be read *before* an unnecessary refill advances `pos`.

## 4. Match Length and Offset Decoding

For a decoded match symbol `sym >= 256`:
1. `token = sym - 256`, `match_len = token & 0x0f`, `offset_bits = token >> 4`.
2. If `match_len == 15`, read extended length directly from `src[pos..]` **before** reading
   `offset_bits` from `bitbuf`:
   - Read `b: u8`.
   - If `b < 255`: `match_len = b + 15`.
   - If `b == 255`: read `x: u16` LE; if `x != 0`, `match_len = x`; else read `y: u32` LE and
     `match_len = y`.
3. Add minimum match length: `match_len += 3`.
4. Read `offset_bits` MSB bits from `bitbuf`:
   - If `offset_bits == 0`: `offset = 1`.
   - Else: `offset = (1 << offset_bits) + read_bits(offset_bits)`.
5. Copy `match_len` bytes starting `offset` bytes back in the output buffer, supporting RLE
   (`offset == 1`), non-overlapping (`offset >= match_len`), and overlapping (`1 < offset <
   match_len`) copies.

## 5. Security & Bomb Caps

- `expected_out_len` is bounded by `MAX_XPRESS_CHUNK_OUTPUT` (1 MiB; SQL Server emits `<= 64 KiB`).
- Every back-reference validates `1 <= offset <= out.len()` and `out.len() + match_len <=
  expected_out_len`.
- Loop iterations are strictly capped at `expected_out_len + 1`.
- All data-scaled allocations acquire permits from `unbak_core::ByteBudget`.
