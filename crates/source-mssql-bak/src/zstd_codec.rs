//! Clean-room RFC 8878 Zstandard (`ZSTD`) backup chunk decompressor for SQL Server 2025
//! `MSSQLBAK` v2 containers (compression algorithm ID `4`).
//!
//! Reference:
//! - RFC 8878 (*Zstandard Compression and the 'application/zstd' Media Type*).
//! - Microsoft SQL Server 2025 Documentation (*Backup Compression — ZSTD algorithm*).
//! - Pure-Rust `ruzstd` decoder (MIT license, zero C / zero `unsafe`).
//!
//! # Safety and Bomb Protection
//! - Rejects any chunk whose declared `expected_len` exceeds [`MAX_ZSTD_CHUNK_OUTPUT`].
//! - Checks the ZSTD frame header's declared `Frame_Content_Size` (when present) before decoding
//!   any block so bombs fail fast without inflating memory.
//! - Streams output in fixed-size reads, halting immediately with [`BakError::DecompressionBomb`]
//!   the moment decoded output exceeds `expected_len` (even when `Frame_Content_Size` is omitted).
//! - All budgeted helpers acquire permits from [`ByteBudget`] before allocating output buffers.

use std::io::Read as _;

use ruzstd::decoding::{FrameDecoder, StreamingDecoder};
use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

use crate::error::{BakError, BakResult};

/// 4-byte RFC 8878 Zstandard frame magic (`0xFD2FB528` little-endian).
pub const ZSTD_FRAME_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

/// Hard upper bound on a single ZSTD backup chunk's decompressed size (4 MiB).
pub const MAX_ZSTD_CHUNK_OUTPUT: usize = 4 * 1024 * 1024;

/// Upper bound on streaming `read()` iterations per chunk (loop cap against stalled streams).
const MAX_READ_ITERATIONS: usize = (MAX_ZSTD_CHUNK_OUTPUT / 64) + 1024;

/// Reusable RFC 8878 ZSTD chunk decoder with strict decompression-bomb enforcement.
pub struct ZstdChunkDecoder {
    frame_decoder: FrameDecoder,
}

impl std::fmt::Debug for ZstdChunkDecoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ZstdChunkDecoder").finish_non_exhaustive()
    }
}

impl Default for ZstdChunkDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl ZstdChunkDecoder {
    /// Allocate a reusable [`ZstdChunkDecoder`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            frame_decoder: FrameDecoder::new(),
        }
    }

    /// Decompress a single RFC 8878 ZSTD chunk `input` into `out`, expecting exactly
    /// `expected_len` output bytes and enforcing [`MAX_ZSTD_CHUNK_OUTPUT`].
    ///
    /// `out` is cleared before writing.
    ///
    /// # Errors
    /// Returns:
    /// - [`BakError::DecompressionBomb`] if `expected_len > MAX_ZSTD_CHUNK_OUTPUT`, if the frame
    ///   header declares a larger content size than `expected_len`, or if decoded bytes exceed
    ///   `expected_len`.
    /// - [`BakError::InvalidZstd`] if `input` is empty, lacks the ZSTD magic, is corrupt, or
    ///   produces fewer than `expected_len` bytes.
    pub fn decompress_into(
        &mut self,
        input: &[u8],
        expected_len: usize,
        out: &mut Vec<u8>,
    ) -> BakResult<()> {
        out.clear();
        self.decompress_append_into(input, expected_len, out)
    }

    /// Decompress a single RFC 8878 ZSTD chunk `input` by appending directly to the end of `out`,
    /// expecting exactly `expected_len` output bytes and enforcing [`MAX_ZSTD_CHUNK_OUTPUT`].
    ///
    /// Reads directly from [`StreamingDecoder`] into the appended slice of `out` without an
    /// intermediate stack buffer, then probes one extra byte after `expected_len` to catch
    /// over-expansion bombs. On any error, `out` is truncated back to its pre-chunk length so
    /// callers never observe partial corrupt bytes.
    ///
    /// # Errors
    /// Returns:
    /// - [`BakError::DecompressionBomb`] if `expected_len > MAX_ZSTD_CHUNK_OUTPUT`, if the frame
    ///   header declares a larger content size than `expected_len`, or if decoded bytes exceed
    ///   `expected_len`.
    /// - [`BakError::InvalidZstd`] if `input` is empty, lacks the ZSTD magic, is corrupt, or
    ///   produces fewer than `expected_len` bytes.
    pub fn decompress_append_into(
        &mut self,
        input: &[u8],
        expected_len: usize,
        out: &mut Vec<u8>,
    ) -> BakResult<()> {
        validate_zstd_chunk_header(input, expected_len)?;

        let mut reader = StreamingDecoder::new_with_decoder(input, &mut self.frame_decoder)
            .map_err(|_| BakError::InvalidZstd {
                offset: 0,
                detail: "failed to parse ZSTD frame header",
            })?;

        validate_zstd_declared_content_size(reader.decoder.content_size(), expected_len)?;

        let base_len = out.len();
        let target_len = base_len
            .checked_add(expected_len)
            .ok_or(BakError::Overflow {
                context: "zstd_output_len",
            })?;

        let result = stream_zstd_append(&mut reader, base_len, expected_len, target_len, out);
        if result.is_err() {
            out.truncate(base_len);
        }
        result
    }
}

fn validate_zstd_chunk_header(input: &[u8], expected_len: usize) -> BakResult<()> {
    if expected_len > MAX_ZSTD_CHUNK_OUTPUT {
        return Err(BakError::DecompressionBomb {
            context: "zstd_chunk_expected_len",
            actual: expected_len,
            limit: MAX_ZSTD_CHUNK_OUTPUT,
        });
    }

    if input.get(0..4) != Some(ZSTD_FRAME_MAGIC.as_slice()) {
        return Err(BakError::InvalidZstd {
            offset: 0,
            detail: "missing RFC 8878 ZSTD frame magic (0x28 0xB5 0x2F 0xFD)",
        });
    }

    // Inspect RFC 8878 Window_Descriptor BEFORE initializing `ruzstd` so a crafted tiny frame
    // with `Frame_Content_Size = 0` and `Window_Descriptor = 0xFF` cannot allocate a multi-MiB
    // ring buffer outside `ByteBudget`.
    if let Some(window_size) = parse_zstd_window_size(input)?
        && window_size > u64::try_from(MAX_ZSTD_CHUNK_OUTPUT).unwrap_or(u64::MAX)
    {
        return Err(BakError::DecompressionBomb {
            context: "zstd_window_size",
            actual: usize::try_from(window_size).unwrap_or(usize::MAX),
            limit: MAX_ZSTD_CHUNK_OUTPUT,
        });
    }

    Ok(())
}

fn validate_zstd_declared_content_size(declared: u64, expected_len: usize) -> BakResult<()> {
    // Fail fast if the ZSTD frame header declares a non-zero content size exceeding our cap or
    // the container chunk header's expected uncompressed size.
    if declared > 0 {
        let declared_usize =
            usize::try_from(declared).map_err(|_| BakError::DecompressionBomb {
                context: "zstd_declared_content_size",
                actual: usize::MAX,
                limit: expected_len,
            })?;
        if declared_usize > MAX_ZSTD_CHUNK_OUTPUT {
            return Err(BakError::DecompressionBomb {
                context: "zstd_declared_content_size",
                actual: declared_usize,
                limit: MAX_ZSTD_CHUNK_OUTPUT,
            });
        }
        if declared_usize > expected_len {
            return Err(BakError::DecompressionBomb {
                context: "zstd_declared_exceeds_chunk_header",
                actual: declared_usize,
                limit: expected_len,
            });
        }
    }
    Ok(())
}

fn stream_zstd_append(
    reader: &mut StreamingDecoder<&[u8], &mut FrameDecoder>,
    base_len: usize,
    expected_len: usize,
    target_len: usize,
    out: &mut Vec<u8>,
) -> BakResult<()> {
    out.resize(target_len, 0);

    let mut written = 0usize;
    let mut iterations = 0usize;

    while written < expected_len {
        iterations += 1;
        if iterations > MAX_READ_ITERATIONS {
            return Err(BakError::DecompressionBomb {
                context: "zstd_read_iterations",
                actual: iterations,
                limit: MAX_READ_ITERATIONS,
            });
        }

        let start = base_len.checked_add(written).ok_or(BakError::Overflow {
            context: "zstd_output_len",
        })?;
        let dst = out.get_mut(start..target_len).ok_or(BakError::Overflow {
            context: "zstd_output_slice",
        })?;

        let n = reader.read(dst).map_err(|_| BakError::InvalidZstd {
            offset: written,
            detail: "corrupt ZSTD compressed block",
        })?;

        if n == 0 {
            break;
        }

        written = written.checked_add(n).ok_or(BakError::Overflow {
            context: "zstd_output_len",
        })?;
        if written > expected_len {
            return Err(BakError::DecompressionBomb {
                context: "zstd_chunk_output",
                actual: written,
                limit: expected_len,
            });
        }
    }

    if written != expected_len {
        return Err(BakError::InvalidZstd {
            offset: written,
            detail: "ZSTD frame produced fewer bytes than declared in chunk header",
        });
    }

    // Probe one extra byte after `expected_len` to detect over-expansion bombs (including frames
    // that omit `Frame_Content_Size`) and drive `ruzstd` to EOF / checksum verification.
    iterations += 1;
    if iterations > MAX_READ_ITERATIONS {
        return Err(BakError::DecompressionBomb {
            context: "zstd_read_iterations",
            actual: iterations,
            limit: MAX_READ_ITERATIONS,
        });
    }
    let mut probe = [0u8; 1];
    let extra = reader.read(&mut probe).map_err(|_| BakError::InvalidZstd {
        offset: written,
        detail: "corrupt ZSTD compressed block",
    })?;
    if extra > 0 {
        return Err(BakError::DecompressionBomb {
            context: "zstd_chunk_output",
            actual: expected_len.saturating_add(extra),
            limit: expected_len,
        });
    }

    Ok(())
}

/// Decompress a single ZSTD chunk into a newly allocated buffer, enforcing
/// [`MAX_ZSTD_CHUNK_OUTPUT`] and exact output length validation.
///
/// # Errors
/// Returns [`BakError::DecompressionBomb`] or [`BakError::InvalidZstd`] on malformed or oversized
/// input.
pub fn decompress_zstd(input: &[u8], expected_len: usize) -> BakResult<Vec<u8>> {
    let mut decoder = ZstdChunkDecoder::new();
    let mut out = Vec::new();
    decoder.decompress_into(input, expected_len, &mut out)?;
    Ok(out)
}

/// Decompress a single ZSTD chunk while reserving `expected_len` bytes from `budget` before
/// allocating the output buffer.
///
/// # Errors
/// Returns [`BakError::DecompressionBomb`], [`BakError::InvalidZstd`], or [`BakError::Core`]
/// (`BudgetExceeded`) if `budget` cannot satisfy the reservation.
pub fn decompress_zstd_budgeted(
    input: &[u8],
    expected_len: usize,
    budget: &ByteBudget,
) -> BakResult<(Vec<u8>, BudgetPermit)> {
    if expected_len > MAX_ZSTD_CHUNK_OUTPUT {
        return Err(BakError::DecompressionBomb {
            context: "zstd_budgeted_expected_len",
            actual: expected_len,
            limit: MAX_ZSTD_CHUNK_OUTPUT,
        });
    }

    let permit = budget
        .try_acquire(expected_len)?
        .ok_or(CoreError::BudgetExceeded {
            requested: expected_len,
            capacity: budget.capacity(),
        })?;

    let mut decoder = ZstdChunkDecoder::new();
    let mut out = Vec::with_capacity(expected_len);
    decoder.decompress_into(input, expected_len, &mut out)?;
    Ok((out, permit))
}

/// Parse the RFC 8878 §3.1.1.1.2 `Window_Size` from a ZSTD frame header when `Single_Segment_Flag`
/// is cleared (`(fhd & 0x20) == 0`). Returns `Ok(None)` when `Single_Segment_Flag` is set (in
/// which case `Window_Size == Frame_Content_Size`, validated via `content_size()`).
fn parse_zstd_window_size(input: &[u8]) -> BakResult<Option<u64>> {
    let fhd = *input.get(4).ok_or(BakError::InvalidZstd {
        offset: 4,
        detail: "ZSTD frame truncated before Frame_Header_Descriptor",
    })?;
    let single_segment = (fhd & 0x20) != 0;
    if single_segment {
        return Ok(None);
    }
    let wd = *input.get(5).ok_or(BakError::InvalidZstd {
        offset: 5,
        detail: "ZSTD frame truncated before Window_Descriptor",
    })?;
    let exponent = u32::from(wd >> 3);
    let mantissa = u64::from(wd & 0x07);
    let window_log = 10u32.checked_add(exponent).ok_or(BakError::Overflow {
        context: "zstd_window_log",
    })?;
    let window_base = 1u64.checked_shl(window_log).ok_or(BakError::Overflow {
        context: "zstd_window_base",
    })?;
    let window_add = (window_base / 8)
        .checked_mul(mantissa)
        .ok_or(BakError::Overflow {
            context: "zstd_window_add",
        })?;
    let window_size = window_base
        .checked_add(window_add)
        .ok_or(BakError::Overflow {
            context: "zstd_window_size",
        })?;
    Ok(Some(window_size))
}

#[cfg(test)]
mod tests {
    use ruzstd::encoding::{CompressionLevel, compress_to_vec};

    use super::*;

    #[test]
    fn roundtrips_real_zstd_frames_with_and_without_budget() {
        // Build a synthetic 64 KiB payload mimicking 8 SQL Server pages.
        let mut payload = Vec::with_capacity(65_536);
        for page_idx in 0..8u32 {
            payload.extend_from_slice(&page_idx.to_le_bytes());
            payload.extend(std::iter::repeat_n(
                u8::try_from(page_idx + 0x20).expect("byte"),
                8188,
            ));
        }
        assert_eq!(payload.len(), 65_536);

        let compressed = compress_to_vec(payload.as_slice(), CompressionLevel::Fastest);
        assert_eq!(&compressed[0..4], &ZSTD_FRAME_MAGIC);
        assert!(
            compressed.len() < payload.len(),
            "expected ZSTD to compress repetitive pages"
        );

        let decoded = decompress_zstd(&compressed, payload.len()).expect("zstd decode");
        assert_eq!(decoded, payload);

        let budget = ByteBudget::new(128 * 1024).expect("budget");
        let (budgeted_out, permit) =
            decompress_zstd_budgeted(&compressed, payload.len(), &budget).expect("budgeted decode");
        assert_eq!(budgeted_out, payload);
        assert_eq!(permit.bytes(), payload.len());
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn rejects_zstd_decompression_bombs_and_budget_exhaustion() {
        // 1) Declared expected_len > MAX_ZSTD_CHUNK_OUTPUT.
        let tiny = compress_to_vec(&[0u8; 64][..], CompressionLevel::Fastest);
        assert!(matches!(
            decompress_zstd(&tiny, MAX_ZSTD_CHUNK_OUTPUT + 1),
            Err(BakError::DecompressionBomb { .. })
        ));

        // 2) Compressed payload expands to 64 KiB, but header lies and claims 512 bytes.
        let bomb_raw = vec![0xAAu8; 65_536];
        let bomb_zstd = compress_to_vec(bomb_raw.as_slice(), CompressionLevel::Fastest);
        assert!(matches!(
            decompress_zstd(&bomb_zstd, 512),
            Err(BakError::DecompressionBomb { .. })
        ));

        // 3) Budget smaller than expected_len fails closed before allocating.
        let small_budget = ByteBudget::new(1024).expect("budget");
        assert!(matches!(
            decompress_zstd_budgeted(&bomb_zstd, bomb_raw.len(), &small_budget),
            Err(BakError::Core(CoreError::BudgetExceeded { .. }))
        ));
    }

    #[test]
    fn rejects_bad_magic_corrupt_payload_and_short_output() {
        assert!(matches!(
            decompress_zstd(b"NOT_ZSTD_DATA", 16),
            Err(BakError::InvalidZstd { .. })
        ));

        let mut corrupt = ZSTD_FRAME_MAGIC.to_vec();
        corrupt.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF]);
        assert!(matches!(
            decompress_zstd(&corrupt, 16),
            Err(BakError::InvalidZstd { .. })
        ));

        let valid = compress_to_vec(&b"hello zstd"[..], CompressionLevel::Fastest);
        assert!(matches!(
            decompress_zstd(&valid, 512),
            Err(BakError::InvalidZstd { .. })
        ));
    }

    #[test]
    fn rejects_huge_window_descriptor_before_block_decoding() {
        // Craft a minimal ZSTD frame with Single_Segment_Flag=0, Frame_Content_Size omitted (0),
        // and Window_Descriptor=0xFF (exponent=31, mantissa=7 -> 3.75 TiB window!).
        let huge_window_frame = [
            0x28, 0xB5, 0x2F, 0xFD, // ZSTD_FRAME_MAGIC
            0x00, // Frame_Header_Descriptor: Single_Segment=0, FCS=0
            0xFF, // Window_Descriptor: 0xFF -> multi-TiB ring buffer
            0x01, 0x00, 0x00, // empty last raw block
        ];
        assert!(matches!(
            decompress_zstd(&huge_window_frame, 64),
            Err(BakError::DecompressionBomb {
                context: "zstd_window_size",
                ..
            })
        ));

        // Window_Descriptor just over 4 MiB (exponent=12 -> window_log=22 -> 4 MiB, mantissa=1 -> 4.5 MiB)
        let over_4mib_frame = [
            0x28,
            0xB5,
            0x2F,
            0xFD,
            0x00,
            (12 << 3) | 1, // 4 MiB + 512 KiB > MAX_ZSTD_CHUNK_OUTPUT (4 MiB)
            0x01,
            0x00,
            0x00,
        ];
        assert!(matches!(
            decompress_zstd(&over_4mib_frame, 64),
            Err(BakError::DecompressionBomb {
                context: "zstd_window_size",
                ..
            })
        ));
    }

    #[test]
    fn decompress_append_into_appends_probes_over_expansion_and_rolls_back() {
        let mut dec = ZstdChunkDecoder::new();
        let c0 = b"chunk-zero-payload";
        let c1 = b"chunk-one-payload-longer";
        let z0 = compress_to_vec(&c0[..], CompressionLevel::Fastest);
        let z1 = compress_to_vec(&c1[..], CompressionLevel::Fastest);

        let mut out = b"HEAD:".to_vec();
        dec.decompress_append_into(&z0, c0.len(), &mut out)
            .expect("append c0");
        dec.decompress_append_into(&z1, c1.len(), &mut out)
            .expect("append c1");
        let mut expected = b"HEAD:".to_vec();
        expected.extend_from_slice(c0);
        expected.extend_from_slice(c1);
        assert_eq!(out, expected);

        // Craft a raw ZSTD frame with Single_Segment=0, Frame_Content_Size omitted (0),
        // Window_Descriptor=0 (1 KiB window), and a single last raw block emitting 5 bytes
        // when `expected_len` is 4 -> triggers 1-byte over-expansion probe bomb + rollback.
        let mut raw_5b_no_fcs = vec![
            0x28, 0xB5, 0x2F, 0xFD, // magic
            0x00, // FHD: Single_Segment=0, FCS omitted
            0x00, // Window_Descriptor: 1 KiB
        ];
        // Block_Header (24-bit LE): Last_Block=1, Block_Type=0 (Raw), Block_Size=5 -> (5 << 3) | 1 = 41
        let block_hdr: u32 = (5 << 3) | 1;
        raw_5b_no_fcs.extend_from_slice(&block_hdr.to_le_bytes()[0..3]);
        raw_5b_no_fcs.extend_from_slice(b"ABCDE");

        assert!(matches!(
            dec.decompress_append_into(&raw_5b_no_fcs, 4, &mut out),
            Err(BakError::DecompressionBomb {
                context: "zstd_chunk_output",
                actual: 5,
                limit: 4,
            })
        ));
        assert_eq!(out, expected, "over-expansion bomb must roll back out");

        // Short output must fail with InvalidZstd and roll back out.
        assert!(matches!(
            dec.decompress_append_into(&z0, c0.len() + 8, &mut out),
            Err(BakError::InvalidZstd { .. })
        ));
        assert_eq!(out, expected, "short output must roll back out");
    }
}
