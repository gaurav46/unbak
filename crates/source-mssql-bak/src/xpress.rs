//! Clean-room `[MS-XCA]` §2.2 LZ77+Huffman (XPRESS) decompressor.
//!
//! Reference: Microsoft Open Specifications `[MS-XCA]`, *Xpress Compression Algorithm*,
//! Section 2.2 ("LZ77+Huffman Decompression Algorithm").
//!
//! # Performance and Safety
//! - Uses a two-level canonical Huffman lookup table (`11`-bit primary table of 4 KiB fitting in
//!   L1 cache + lazily populated 16-entry secondary subtables for 12..=15-bit codes) inside a
//!   reusable [`XpressHuffmanDecoder`] so chunk decompression performs zero heap allocations per
//!   chunk.
//! - Uses checked arithmetic, `.get(...)` slicing, strict canonical code-tree validation, and
//!   output-length bomb caps (`MAX_XPRESS_CHUNK_OUTPUT`).

use unbak_core::{BudgetPermit, ByteBudget};

use crate::error::{BakError, BakResult};

/// Number of symbols in the `[MS-XCA]` LZ77+Huffman alphabet (`0..=255` literals, `256..=511`
/// match tokens).
const NUM_SYMBOLS: usize = 512;

/// Byte length of the packed 4-bit Huffman code-length table at the start of every chunk.
const HUFFMAN_TABLE_BYTES: usize = NUM_SYMBOLS / 2;

/// Maximum canonical Huffman code length in `[MS-XCA]` LZ77+Huffman (4-bit nibble).
const MAX_CODE_BITS: usize = 15;

/// Primary direct lookup table bit width (`2^11 = 2048` entries = 4 KiB).
const PRIMARY_BITS: usize = 11;

/// Number of entries in the primary direct lookup table.
const PRIMARY_SIZE: usize = 1 << PRIMARY_BITS;

/// Number of remaining bits resolved by a secondary subtable (`15 - 11 = 4`).
const SECONDARY_BITS: usize = MAX_CODE_BITS - PRIMARY_BITS;

/// Fixed entry count of each secondary subtable (`2^4 = 16`).
const SECONDARY_SUBTABLE_SIZE: usize = 1 << SECONDARY_BITS;

/// Maximum number of distinct 11-bit prefixes that can own secondary subtables.
/// Since there are at most 512 symbols total, at most 512 prefixes can have long codes.
const MAX_SECONDARY_SUBTABLES: usize = NUM_SYMBOLS;

/// Total capacity of the flat secondary lookup pool (`512 * 16 = 8192` entries = 16 KiB).
const SECONDARY_POOL_SIZE: usize = MAX_SECONDARY_SUBTABLES * SECONDARY_SUBTABLE_SIZE;

/// Flag bit marking an indirect secondary-subtable reference in the primary table.
const INDIRECT_FLAG: u16 = 0x8000;

/// Hard upper bound on a single XPRESS chunk's decompressed size (1 MiB; SQL Server 2022 uses
/// up to 64 KiB per chunk in `MSSQLBAK` v2).
pub const MAX_XPRESS_CHUNK_OUTPUT: usize = 1024 * 1024;

/// Reusable `[MS-XCA]` LZ77+Huffman decoder with zero per-chunk heap allocations.
#[derive(Debug, Clone)]
pub struct XpressHuffmanDecoder {
    primary: Box<[u16; PRIMARY_SIZE]>,
    secondary: Box<[u16; SECONDARY_POOL_SIZE]>,
}

impl Default for XpressHuffmanDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl XpressHuffmanDecoder {
    /// Allocate a reusable XPRESS Huffman decoder (20 KiB internal lookup scratch).
    #[must_use]
    pub fn new() -> Self {
        Self {
            primary: Box::new([0u16; PRIMARY_SIZE]),
            secondary: Box::new([0u16; SECONDARY_POOL_SIZE]),
        }
    }

    /// Build canonical Huffman lookup tables from the 256-byte packed 4-bit length array.
    #[expect(clippy::too_many_lines)]
    fn build_tables(&mut self, table_bytes: &[u8]) -> BakResult<()> {
        if table_bytes.len() < HUFFMAN_TABLE_BYTES {
            return Err(BakError::UnexpectedEof {
                context: "xpress_huffman_table",
                offset: 0,
                needed: HUFFMAN_TABLE_BYTES,
            });
        }

        let mut lengths = [0u8; NUM_SYMBOLS];
        let mut bl_count = [0usize; MAX_CODE_BITS + 1];
        let mut total_symbols = 0usize;

        for (i, &byte) in table_bytes.iter().take(HUFFMAN_TABLE_BYTES).enumerate() {
            let low = byte & 0x0f;
            let high = byte >> 4;
            let sym_lo = i * 2;
            let sym_hi = sym_lo + 1;

            lengths[sym_lo] = low;
            if low > 0 {
                bl_count[usize::from(low)] += 1;
                total_symbols += 1;
            }

            lengths[sym_hi] = high;
            if high > 0 {
                bl_count[usize::from(high)] += 1;
                total_symbols += 1;
            }
        }

        if total_symbols == 0 {
            return Err(BakError::InvalidXpress {
                offset: 0,
                detail: "empty Huffman code-length table",
            });
        }

        // Assign canonical codes per [MS-XCA] §2.2.3 (increasing code length, then symbol value).
        let mut next_code = [0usize; MAX_CODE_BITS + 1];
        let mut code = 0usize;
        for bits in 1..=MAX_CODE_BITS {
            code = code
                .checked_add(bl_count[bits - 1])
                .and_then(|v| v.checked_shl(1))
                .ok_or(BakError::InvalidXpress {
                    offset: 0,
                    detail: "canonical Huffman code overflow",
                })?;
            next_code[bits] = code;
        }

        // Validate Kraft's inequality / no over-subscribed code space.
        let final_space =
            code.checked_add(bl_count[MAX_CODE_BITS])
                .ok_or(BakError::InvalidXpress {
                    offset: 0,
                    detail: "canonical Huffman code space overflow",
                })?;
        if final_space > (1usize << MAX_CODE_BITS) {
            return Err(BakError::InvalidXpress {
                offset: 0,
                detail: "over-subscribed Huffman code tree",
            });
        }

        self.primary.fill(0);
        let mut subtables_used = 0usize;

        for (sym, &len_u8) in lengths.iter().enumerate() {
            if len_u8 == 0 {
                continue;
            }
            let len = usize::from(len_u8);
            let assigned = next_code[len];
            if assigned >= (1usize << len) {
                return Err(BakError::InvalidXpress {
                    offset: 0,
                    detail: "Huffman code exceeds bit width",
                });
            }
            next_code[len] = assigned + 1;

            let packed_sym = u16::try_from(sym).map_err(|_| BakError::Overflow {
                context: "xpress_huffman_symbol",
            })?;
            let entry = (packed_sym << 4) | u16::from(len_u8);

            if len <= PRIMARY_BITS {
                let shift = PRIMARY_BITS - len;
                let start = assigned << shift;
                let count = 1usize << shift;
                let end = start + count;
                if let Some(slot_slice) = self.primary.get_mut(start..end) {
                    slot_slice.fill(entry);
                } else {
                    return Err(BakError::InvalidXpress {
                        offset: 0,
                        detail: "primary Huffman table index out of bounds",
                    });
                }
            } else {
                let extra_bits = len - PRIMARY_BITS;
                let prefix = assigned >> extra_bits;
                let suffix_mask = (1usize << extra_bits) - 1;
                let suffix = assigned & suffix_mask;

                let primary_slot = self
                    .primary
                    .get_mut(prefix)
                    .ok_or(BakError::InvalidXpress {
                        offset: 0,
                        detail: "primary Huffman prefix out of bounds",
                    })?;

                let sub_idx = if (*primary_slot & INDIRECT_FLAG) != 0 {
                    usize::from(*primary_slot & !INDIRECT_FLAG)
                } else {
                    if *primary_slot != 0 {
                        return Err(BakError::InvalidXpress {
                            offset: 0,
                            detail: "ambiguous Huffman prefix collision",
                        });
                    }
                    if subtables_used >= MAX_SECONDARY_SUBTABLES {
                        return Err(BakError::InvalidXpress {
                            offset: 0,
                            detail: "secondary Huffman subtable pool exhausted",
                        });
                    }
                    let id = subtables_used;
                    subtables_used += 1;
                    let base = id * SECONDARY_SUBTABLE_SIZE;
                    if let Some(sub) = self.secondary.get_mut(base..base + SECONDARY_SUBTABLE_SIZE)
                    {
                        sub.fill(0);
                    }
                    let id_u16 = u16::try_from(id).map_err(|_| BakError::Overflow {
                        context: "xpress_secondary_id",
                    })?;
                    *primary_slot = INDIRECT_FLAG | id_u16;
                    id
                };

                let shift = SECONDARY_BITS - extra_bits;
                let start = sub_idx * SECONDARY_SUBTABLE_SIZE + (suffix << shift);
                let count = 1usize << shift;
                let end = start + count;
                if let Some(sub_slice) = self.secondary.get_mut(start..end) {
                    sub_slice.fill(entry);
                } else {
                    return Err(BakError::InvalidXpress {
                        offset: 0,
                        detail: "secondary Huffman table index out of bounds",
                    });
                }
            }
        }

        Ok(())
    }

    /// Decompress one `[MS-XCA]` LZ77+Huffman chunk `src` into `out`, expecting exactly
    /// `expected_out_len` uncompressed bytes.
    ///
    /// `out` is cleared before writing and will contain `expected_out_len` bytes on success.
    ///
    /// # Errors
    /// Returns [`BakError::DecompressionBomb`] if `expected_out_len` exceeds
    /// [`MAX_XPRESS_CHUNK_OUTPUT`] or a match overflows `expected_out_len`, or
    /// [`BakError::InvalidXpress`] / [`BakError::UnexpectedEof`] on malformed compressed data.
    pub fn decompress_into(
        &mut self,
        src: &[u8],
        expected_out_len: usize,
        out: &mut Vec<u8>,
    ) -> BakResult<()> {
        out.clear();
        self.decompress_append_into(src, expected_out_len, out)
    }

    /// Decompress one `[MS-XCA]` LZ77+Huffman chunk `src` by appending directly to the end of
    /// `out`, expecting exactly `expected_out_len` uncompressed bytes.
    ///
    /// Loop progress, LZ77 back-references (`offset <= chunk_written`), and `expected_out_len`
    /// bounds are validated relative to `out.len()` at entry. On any error, `out` is truncated
    /// back to its pre-chunk length so callers never observe partial corrupt bytes.
    ///
    /// # Errors
    /// Returns [`BakError::DecompressionBomb`] if `expected_out_len` exceeds
    /// [`MAX_XPRESS_CHUNK_OUTPUT`] or a match overflows `expected_out_len`, or
    /// [`BakError::InvalidXpress`] / [`BakError::UnexpectedEof`] on malformed compressed data.
    pub fn decompress_append_into(
        &mut self,
        src: &[u8],
        expected_out_len: usize,
        out: &mut Vec<u8>,
    ) -> BakResult<()> {
        if expected_out_len > MAX_XPRESS_CHUNK_OUTPUT {
            return Err(BakError::DecompressionBomb {
                context: "xpress_chunk_expected_len",
                actual: expected_out_len,
                limit: MAX_XPRESS_CHUNK_OUTPUT,
            });
        }

        if expected_out_len == 0 {
            return Ok(());
        }

        let base_len = out.len();
        let target_len = base_len
            .checked_add(expected_out_len)
            .ok_or(BakError::Overflow {
                context: "xpress_output_len",
            })?;

        let result = self.decompress_append_inner(src, base_len, expected_out_len, target_len, out);
        if result.is_err() {
            out.truncate(base_len);
        }
        result
    }

    #[expect(clippy::too_many_lines)]
    fn decompress_append_inner(
        &mut self,
        src: &[u8],
        base_len: usize,
        expected_out_len: usize,
        target_len: usize,
        out: &mut Vec<u8>,
    ) -> BakResult<()> {
        self.build_tables(src)?;

        // Pre-size the destination window slice so the hot loop writes directly into `out`
        // via a register-local `written` cursor with zero per-byte `Vec::push` capacity checks.
        out.resize(target_len, 0);
        let dst = out
            .get_mut(base_len..target_len)
            .ok_or(BakError::Overflow {
                context: "xpress_output_slice",
            })?;

        let mut pos = HUFFMAN_TABLE_BYTES;
        let w1 = read_u16_padded(src, &mut pos);
        let w2 = read_u16_padded(src, &mut pos);
        let mut bitbuf: u32 = (u32::from(w1) << 16) | u32::from(w2);
        // Per [MS-XCA] §2.2.4, `extra_bits` tracks remaining bits in the lower 16-bit word;
        // refill occurs strictly when `extra_bits < 0` (NOT `<= 0`).
        let mut extra_bits: i32 = 16;

        // Loop cap guarantees termination even on hostile inputs.
        let max_steps = expected_out_len.saturating_add(1);
        let mut steps = 0usize;
        let mut written = 0usize;

        while written < expected_out_len {
            steps += 1;
            if steps > max_steps {
                return Err(BakError::DecompressionBomb {
                    context: "xpress_decode_loop",
                    actual: steps,
                    limit: max_steps,
                });
            }

            let top11 = usize::try_from(bitbuf >> 21).map_err(|_| BakError::Overflow {
                context: "xpress_primary_index",
            })?;
            let primary_entry = self.primary[top11];

            let entry = if (primary_entry & INDIRECT_FLAG) != 0 {
                let sub_id = usize::from(primary_entry & !INDIRECT_FLAG);
                let sub_off =
                    usize::try_from((bitbuf >> 17) & 0x0f).map_err(|_| BakError::Overflow {
                        context: "xpress_secondary_offset",
                    })?;
                let idx = sub_id
                    .checked_mul(SECONDARY_SUBTABLE_SIZE)
                    .and_then(|b| b.checked_add(sub_off))
                    .ok_or(BakError::Overflow {
                        context: "xpress_secondary_index",
                    })?;
                *self.secondary.get(idx).ok_or(BakError::InvalidXpress {
                    offset: pos,
                    detail: "secondary Huffman index out of bounds",
                })?
            } else {
                primary_entry
            };

            if entry == 0 {
                return Err(BakError::InvalidXpress {
                    offset: pos,
                    detail: "encountered unassigned Huffman code",
                });
            }

            let code_len = u8::try_from(entry & 0x0f).map_err(|_| BakError::Overflow {
                context: "xpress_code_len",
            })?;
            let sym = entry >> 4;

            consume_bits(&mut bitbuf, &mut extra_bits, code_len, src, &mut pos);

            if sym < 256 {
                let literal = u8::try_from(sym).map_err(|_| BakError::Overflow {
                    context: "xpress_literal",
                })?;
                if let Some(slot) = dst.get_mut(written) {
                    *slot = literal;
                }
                written += 1;
                continue;
            }

            // Match token (256..=511).
            let token = sym - 256;
            let mut match_len = usize::from(token & 0x0f);
            let offset_bits = u8::try_from(token >> 4).map_err(|_| BakError::Overflow {
                context: "xpress_offset_bits",
            })?;

            // Extended match length bytes are read directly from `src[pos..]` BEFORE reading
            // `offset_bits` from the bit buffer ([MS-XCA] §2.2.4).
            if match_len == 15 {
                let b = *src.get(pos).ok_or(BakError::UnexpectedEof {
                    context: "xpress_match_len_u8",
                    offset: pos,
                    needed: 1,
                })?;
                pos = pos.checked_add(1).ok_or(BakError::Overflow {
                    context: "xpress_pos_u8",
                })?;

                if b == 255 {
                    let u16_end = pos.checked_add(2).ok_or(BakError::Overflow {
                        context: "xpress_pos_u16",
                    })?;
                    let b2 = src.get(pos..u16_end).ok_or(BakError::UnexpectedEof {
                        context: "xpress_match_len_u16",
                        offset: pos,
                        needed: 2,
                    })?;
                    pos = u16_end;
                    let ext16 = u16::from_le_bytes([b2[0], b2[1]]);

                    if ext16 == 0 {
                        let u32_end = pos.checked_add(4).ok_or(BakError::Overflow {
                            context: "xpress_pos_u32",
                        })?;
                        let b4 = src.get(pos..u32_end).ok_or(BakError::UnexpectedEof {
                            context: "xpress_match_len_u32",
                            offset: pos,
                            needed: 4,
                        })?;
                        pos = u32_end;
                        let ext32 = u32::from_le_bytes([b4[0], b4[1], b4[2], b4[3]]);
                        match_len = usize::try_from(ext32).map_err(|_| BakError::Overflow {
                            context: "xpress_match_len_u32_usize",
                        })?;
                    } else {
                        match_len = usize::from(ext16);
                    }
                } else {
                    match_len = usize::from(b) + 15;
                }
            }

            match_len = match_len.checked_add(3).ok_or(BakError::Overflow {
                context: "xpress_match_len_add3",
            })?;

            let offset = if offset_bits > 0 {
                let extra = bitbuf >> (32 - u32::from(offset_bits));
                consume_bits(&mut bitbuf, &mut extra_bits, offset_bits, src, &mut pos);
                let base =
                    1usize
                        .checked_shl(u32::from(offset_bits))
                        .ok_or(BakError::Overflow {
                            context: "xpress_offset_base",
                        })?;
                let extra_usize = usize::try_from(extra).map_err(|_| BakError::Overflow {
                    context: "xpress_offset_extra",
                })?;
                base.checked_add(extra_usize).ok_or(BakError::Overflow {
                    context: "xpress_offset_sum",
                })?
            } else {
                1usize
            };

            if offset == 0 || offset > written {
                return Err(BakError::InvalidXpress {
                    offset: pos,
                    detail: "match back-reference exceeds current output length",
                });
            }

            let new_chunk_len = written.checked_add(match_len).ok_or(BakError::Overflow {
                context: "xpress_output_len",
            })?;
            if new_chunk_len > expected_out_len {
                return Err(BakError::DecompressionBomb {
                    context: "xpress_match_overflow",
                    actual: new_chunk_len,
                    limit: expected_out_len,
                });
            }

            copy_match_slice(dst, written, offset, match_len);
            written = new_chunk_len;
        }

        Ok(())
    }
}

/// Fast, 100% safe LZ77 match copy into a pre-sized slice supporting RLE (`offset == 1`),
/// non-overlapping (`offset >= match_len`), and overlapping (`1 < offset < match_len`) matches.
#[inline]
fn copy_match_slice(dst: &mut [u8], written: usize, offset: usize, match_len: usize) {
    if offset == 1 {
        if let Some(&byte) = dst.get(written - 1)
            && let Some(target) = dst.get_mut(written..written + match_len)
        {
            target.fill(byte);
        }
        return;
    }

    let start = written - offset;
    if offset >= match_len {
        dst.copy_within(start..start + match_len, written);
        return;
    }

    // Overlapping match: copy exponentially growing spans (`offset`, `2*offset`, ...).
    let mut cur = written;
    let mut remaining = match_len;
    let mut span = offset;
    while remaining > 0 {
        let take = remaining.min(span);
        let cur_start = cur - span;
        dst.copy_within(cur_start..cur_start + take, cur);
        cur += take;
        remaining -= take;
        span = span.saturating_mul(2);
    }
}

/// Read a little-endian `u16` from `src[pos..]`, zero-padding past EOF per `[MS-XCA]` §2.2.4.
#[inline]
fn read_u16_padded(src: &[u8], pos: &mut usize) -> u16 {
    if let Some(end) = pos.checked_add(2)
        && let Some(pair) = src.get(*pos..end)
    {
        *pos = end;
        u16::from_le_bytes([pair[0], pair[1]])
    } else if let Some(&lo) = src.get(*pos) {
        *pos = pos.saturating_add(1);
        u16::from(lo)
    } else {
        0
    }
}

/// Consume `n` bits (`1..=15`) from the 32-bit MSB-first bit buffer, refilling one `u16` LE word
/// strictly when `extra_bits < 0` per `[MS-XCA]` §2.2.4.
#[inline]
fn consume_bits(bitbuf: &mut u32, extra_bits: &mut i32, n: u8, src: &[u8], pos: &mut usize) {
    *bitbuf = bitbuf.wrapping_shl(u32::from(n));
    *extra_bits -= i32::from(n);
    if *extra_bits < 0 {
        let word = read_u16_padded(src, pos);
        let shift = (-*extra_bits).unsigned_abs();
        *bitbuf |= u32::from(word).wrapping_shl(shift);
        *extra_bits += 16;
    }
}

/// One-shot convenience helper to decompress a single `[MS-XCA]` LZ77+Huffman chunk.
///
/// For hot loops, reuse an [`XpressHuffmanDecoder`] with [`XpressHuffmanDecoder::decompress_into`]
/// to avoid per-chunk table allocation.
///
/// # Errors
/// Returns [`BakError`] on malformed input or if `expected_out_len > MAX_XPRESS_CHUNK_OUTPUT`.
pub fn decompress_xpress_huffman(src: &[u8], expected_out_len: usize) -> BakResult<Vec<u8>> {
    if expected_out_len > MAX_XPRESS_CHUNK_OUTPUT {
        return Err(BakError::DecompressionBomb {
            context: "xpress_one_shot_len",
            actual: expected_out_len,
            limit: MAX_XPRESS_CHUNK_OUTPUT,
        });
    }
    let mut decoder = XpressHuffmanDecoder::new();
    let mut out = Vec::with_capacity(expected_out_len);
    decoder.decompress_into(src, expected_out_len, &mut out)?;
    Ok(out)
}

/// Decompress a single `[MS-XCA]` LZ77+Huffman chunk after reserving `expected_out_len` bytes from
/// `budget`.
///
/// Returns both the decompressed buffer and its holding [`BudgetPermit`].
///
/// # Errors
/// Returns [`BakError::Core`] if `budget` rejects or closes, or [`BakError`] on invalid XPRESS data.
pub async fn decompress_xpress_huffman_budgeted(
    decoder: &mut XpressHuffmanDecoder,
    src: &[u8],
    expected_out_len: usize,
    budget: &ByteBudget,
) -> BakResult<(Vec<u8>, BudgetPermit)> {
    if expected_out_len > MAX_XPRESS_CHUNK_OUTPUT {
        return Err(BakError::DecompressionBomb {
            context: "xpress_budgeted_len",
            actual: expected_out_len,
            limit: MAX_XPRESS_CHUNK_OUTPUT,
        });
    }
    let permit = budget.acquire(expected_out_len).await?;
    let mut out = Vec::with_capacity(expected_out_len);
    decoder.decompress_into(src, expected_out_len, &mut out)?;
    Ok((out, permit))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a minimal valid `[MS-XCA]` LZ77+Huffman chunk encoding:
    /// - literal `'A'` (code `0`, len 1)
    /// - match token `sym = 256 + 1` (len = `1 + 3 = 4`, `offset_bits` = 0 -> offset = 1) (code `1`, len 1)
    ///
    /// Expected output: `b"AAAAA"` (5 bytes).
    fn craft_rle_chunk() -> Vec<u8> {
        let mut src = vec![0u8; HUFFMAN_TABLE_BYTES];
        // Symbol 65 ('A', odd): high nibble of byte 65/2 = 32 -> len 1
        src[32] |= 1 << 4;
        // Symbol 257 (256 + 1: match_len=1 (+3=4), offset_bits=0 -> offset=1, odd): high nibble of byte 257/2 = 128 -> len 1
        src[128] |= 1 << 4;
        // Canonical order: sym 65 gets code 0 (1 bit), sym 257 gets code 1 (1 bit).
        // Stream bits: `0` (literal 'A'), `1` (match offset=1 len=4) -> MSB-first in first u16: 0b0100_0000_0000_0000 = 0x4000
        src.extend_from_slice(&0x4000u16.to_le_bytes());
        src.extend_from_slice(&0x0000u16.to_le_bytes());
        src
    }

    #[test]
    fn decompresses_synthetic_rle_chunk() {
        let src = craft_rle_chunk();
        let out = decompress_xpress_huffman(&src, 5).expect("valid synthetic chunk");
        assert_eq!(out, b"AAAAA");
    }

    #[test]
    fn rejects_short_and_empty_huffman_tables() {
        assert!(matches!(
            decompress_xpress_huffman(&[0u8; 10], 16),
            Err(BakError::UnexpectedEof { .. })
        ));
        assert!(matches!(
            decompress_xpress_huffman(&[0u8; 256], 16),
            Err(BakError::InvalidXpress { .. })
        ));
    }

    #[test]
    fn rejects_over_subscribed_huffman_tree() {
        // Assign length 1 to 4 symbols (Kraft sum = 2.0 > 1.0).
        let mut src = vec![0u8; 260];
        src[0] = 0x11;
        src[1] = 0x11;
        assert!(matches!(
            decompress_xpress_huffman(&src, 16),
            Err(BakError::InvalidXpress { .. })
        ));
    }

    #[test]
    fn rejects_decompression_bomb_cap() {
        let src = craft_rle_chunk();
        assert!(matches!(
            decompress_xpress_huffman(&src, MAX_XPRESS_CHUNK_OUTPUT + 1),
            Err(BakError::DecompressionBomb { .. })
        ));
        // Asking for 4 bytes when the chunk emits 1 + 4 = 5 bytes must trip overflow bomb check.
        assert!(matches!(
            decompress_xpress_huffman(&src, 4),
            Err(BakError::DecompressionBomb { .. })
        ));
    }

    #[test]
    fn rejects_invalid_back_reference_at_output_start() {
        let mut src = vec![0u8; HUFFMAN_TABLE_BYTES];
        // Only symbol 256 (match offset=1, len=3) with length 1 -> code 0.
        src[128] |= 1;
        src.extend_from_slice(&[0u8; 4]);
        assert!(matches!(
            decompress_xpress_huffman(&src, 4),
            Err(BakError::InvalidXpress { .. })
        ));
    }

    #[test]
    fn overlapping_copy_matches_byte_by_byte_reference() {
        let mut buf = vec![0u8; 13];
        buf[0..3].copy_from_slice(b"XYZ");
        copy_match_slice(&mut buf, 3, 3, 10);
        assert_eq!(buf, b"XYZXYZXYZXYZX");
    }

    #[tokio::test]
    async fn budgeted_decompression_tracks_and_releases_permits() {
        let budget = ByteBudget::new(1024).expect("budget");
        let mut dec = XpressHuffmanDecoder::new();
        let src = craft_rle_chunk();
        let (out, permit) = decompress_xpress_huffman_budgeted(&mut dec, &src, 5, &budget)
            .await
            .expect("budgeted decode");
        assert_eq!(out, b"AAAAA");
        assert_eq!(budget.stats().in_use, 5);
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn decompress_append_into_appends_multiple_chunks_and_blocks_cross_chunk_backref() {
        let mut dec = XpressHuffmanDecoder::new();
        let rle = craft_rle_chunk();

        // Append two valid chunks directly into the same output vector.
        let mut out = b"PREFIX".to_vec();
        dec.decompress_append_into(&rle, 5, &mut out)
            .expect("chunk 0");
        dec.decompress_append_into(&rle, 5, &mut out)
            .expect("chunk 1");
        assert_eq!(out, b"PREFIXAAAAAAAAAA");

        // Chunk N > 0 with an immediate back-reference (offset=1) must fail with InvalidXpress
        // even though `out.len() > 1` (previous chunk bytes exist), and must roll back `out`.
        let mut bad_start = vec![0u8; HUFFMAN_TABLE_BYTES];
        bad_start[128] |= 1; // sym 256 (match offset=1, len=3), code 0
        bad_start.extend_from_slice(&[0u8; 4]);
        let pre_len = out.len();
        assert!(matches!(
            dec.decompress_append_into(&bad_start, 4, &mut out),
            Err(BakError::InvalidXpress { .. })
        ));
        assert_eq!(out.len(), pre_len);

        // Chunk N > 0 that emits 1 literal ('A') then a back-reference with offset=2 (reaching
        // into chunk N-1) must fail with InvalidXpress and truncate the partial literal.
        let mut cross_chunk = vec![0u8; HUFFMAN_TABLE_BYTES];
        cross_chunk[65 / 2] |= 1 << 4; // sym 65 ('A', odd): len 1 -> code 0
        // sym 256 + (1 << 4) = 272 (even): offset_bits=1 (offset = 2 + extra), match_len=0 (+3=3)
        cross_chunk[272 / 2] |= 1; // sym 272 (even): len 1 -> code 1
        // Bits: '0' (literal 'A'), '1' (match token), '0' (extra=0 -> offset=2) -> 0x4000
        cross_chunk.extend_from_slice(&0x4000u16.to_le_bytes());
        cross_chunk.extend_from_slice(&0x0000u16.to_le_bytes());
        assert!(matches!(
            dec.decompress_append_into(&cross_chunk, 4, &mut out),
            Err(BakError::InvalidXpress { .. })
        ));
        assert_eq!(
            out, b"PREFIXAAAAAAAAAA",
            "failed chunk must roll back partial literal"
        );

        // Chunk N > 0 that overflows expected_out_len (1 + 4 = 5 > 4) must fail with
        // DecompressionBomb and roll back the partial literal.
        assert!(matches!(
            dec.decompress_append_into(&rle, 4, &mut out),
            Err(BakError::DecompressionBomb {
                context: "xpress_match_overflow",
                actual: 5,
                limit: 4,
            })
        ));
        assert_eq!(out, b"PREFIXAAAAAAAAAA");
    }
}
