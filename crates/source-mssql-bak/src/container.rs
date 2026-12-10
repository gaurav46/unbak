//! Clean-room SQL Server `.bak` container framing (`TAPE` uncompressed MTF and `MSSQLBAK` v2
//! XPRESS-compressed streams).
//!
//! Format details are documented in `docs/formats/mssql-bak-container.md`.

use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

use crate::error::{BakError, BakResult};
use crate::xpress::{MAX_XPRESS_CHUNK_OUTPUT, XpressHuffmanDecoder};
use crate::zstd_codec::{MAX_ZSTD_CHUNK_OUTPUT, ZstdChunkDecoder};

/// 4-byte magic at offset 0 of an uncompressed MTF 1.0 backup.
pub const TAPE_MAGIC: &[u8; 4] = b"TAPE";

/// 8-byte magic at offset 0 of a compressed SQL Server `MSSQLBAK` container.
pub const MSSQLBAK_MAGIC: &[u8; 8] = b"MSSQLBAK";

/// 4-byte magic of an MTF Soft Filemark Block (`SFMB`), stored uncompressed on 4 KiB boundaries.
pub const SFMB_MAGIC: &[u8; 4] = b"SFMB";

/// Size of the `MSSQLBAK` v2 file header preceding the first compressed segment (`0x1e0` = 480 B).
pub const MSSQLBAK_HEADER_SIZE: usize = 0x1e0;

/// Size of each compressed/uncompressed chunk header inside `MSSQLBAK` v2 (28 bytes).
pub const CHUNK_HEADER_SIZE: usize = 28;

/// Sector granularity used to encode uncompressed chunk sizes (`uncomp_sectors * 512`).
const SECTOR_SIZE: usize = 512;

/// Tape block alignment size for `SFMB` blocks and segment padding (4 KiB).
const TAPE_BLOCK_ALIGN: usize = 4096;

/// Supported `MSSQLBAK` container version.
const MSSQLBAK_VERSION_2: u32 = 2;

/// Chunk flag: uncompressed payload (`uncomp_sectors * 512` raw bytes).
const FLAG_UNCOMPRESSED_CHUNK: u8 = 0x20;

/// Chunk flag: compressed payload (`comp_len` bytes decompressing to `uncomp_sectors * 512` bytes).
const FLAG_COMPRESSED_CHUNK: u8 = 0x21;

/// Segment trailer flag: end of compressed segment without a seek index.
const FLAG_SEGMENT_END: u8 = 0x24;

/// Segment trailer flag: end of compressed segment followed by a seek index table.
const FLAG_SEGMENT_END_WITH_INDEX: u8 = 0x2c;

/// Upper bound on chunk descriptors accepted from a single container (loop cap).
const MAX_CHUNKS: usize = 1_000_000;

/// Upper bound on seek-index entries accepted from a single `0x2c` trailer.
const MAX_SEEK_INDEX_ENTRIES: usize = 1_000_000;

/// Default decompression-bomb cap when materializing an entire `MSSQLBAK` v2 file into memory
/// (512 MiB). Streaming partition reads operate chunk-by-chunk with far smaller memory bounds.
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: usize = 512 * 1024 * 1024;

/// Detected top-level container format of a `.bak` file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerFormat {
    /// Uncompressed MTF 1.0 stream starting with `TAPE`.
    MtfUncompressed,
    /// Compressed `MSSQLBAK` v2 container starting with `MSSQLBAK`.
    MssqlBakV2 {
        /// Container format version (currently `2`).
        version: u32,
        /// Compression algorithm identifier.
        algorithm: CompressionAlgorithm,
    },
}

/// Compression algorithm declared in the `MSSQLBAK` v2 header (`offset 0x0c`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompressionAlgorithm {
    /// Algorithm 3: `[MS-XCA]` LZ77+Huffman (XPRESS).
    Xpress,
    /// Algorithm 4: RFC 8878 Zstandard (ZSTD, introduced in SQL Server 2025).
    Zstd,
}

impl CompressionAlgorithm {
    /// Per-chunk decompression-bomb output cap for this algorithm.
    #[must_use]
    pub const fn max_chunk_output(self) -> usize {
        match self {
            Self::Xpress => MAX_XPRESS_CHUNK_OUTPUT,
            Self::Zstd => MAX_ZSTD_CHUNK_OUTPUT,
        }
    }
}

/// Kind of physical frame indexed inside an `MSSQLBAK` v2 container.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChunkKind {
    /// Compressed chunk (`flags == 0x21`, algorithm specified in `MSSQLBAK` v2 header).
    Compressed,
    /// Raw uncompressed chunk (`flags == 0x20`).
    Uncompressed,
    /// Uncompressed 4 KiB `SFMB` soft-filemark block.
    Sfmb,
}

/// Indexed descriptor of one independently decodable chunk inside an `MSSQLBAK` v2 container.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompressedChunkDesc {
    /// Zero-based sequential chunk index.
    pub index: usize,
    /// Frame kind.
    pub kind: ChunkKind,
    /// Byte offset of the payload (or `SFMB` block) inside the `.bak` file.
    pub payload_offset: usize,
    /// Byte length of the stored payload in the `.bak` file.
    pub payload_len: usize,
    /// Logical byte offset in the reconstructed uncompressed MTF stream.
    pub uncompressed_offset: u64,
    /// Uncompressed byte length emitted by this chunk.
    pub uncompressed_len: usize,
}

/// Seek-index entry parsed from an `0x2c` `MSSQLBAK` v2 segment trailer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SeekIndexEntry {
    /// Logical byte offset in the uncompressed MTF stream.
    pub uncompressed_offset: u64,
    /// Physical byte offset in the compressed `.bak` file.
    pub compressed_offset: u64,
}

/// Parsed container index for a SQL Server `.bak` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BakContainer {
    /// Detected container format.
    pub format: ContainerFormat,
    /// Indexed chunks (populated for `MSSQLBAK` v2; empty for uncompressed MTF).
    pub chunks: Vec<CompressedChunkDesc>,
    /// Optional seek-index entries extracted from `0x2c` segment trailers.
    pub seek_index: Vec<SeekIndexEntry>,
    /// Total uncompressed byte length of the MTF stream.
    pub total_uncompressed_bytes: u64,
}

/// Detect the top-level container format from the first bytes of a `.bak` file.
///
/// # Errors
/// Returns [`BakError::UnexpectedEof`] if fewer than 16 bytes are available,
/// [`BakError::InvalidContainer`] if the magic is unrecognized, or
/// [`BakError::UnsupportedFeature`] for unsupported `MSSQLBAK` versions or compression algorithms.
pub fn detect_format(data: &[u8]) -> BakResult<ContainerFormat> {
    if data.get(0..4) == Some(TAPE_MAGIC.as_slice()) {
        return Ok(ContainerFormat::MtfUncompressed);
    }

    let hdr = data.get(0..16).ok_or(BakError::UnexpectedEof {
        context: "container_magic",
        offset: 0,
        needed: 16,
    })?;

    if hdr.get(0..8) != Some(MSSQLBAK_MAGIC.as_slice()) {
        return Err(BakError::InvalidContainer {
            offset: 0,
            detail: "unrecognized backup header magic (expected TAPE or MSSQLBAK)",
        });
    }

    let version = u32::from_le_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
    if version != MSSQLBAK_VERSION_2 {
        return Err(BakError::UnsupportedFeature {
            detail: "only MSSQLBAK version 2 is supported in P0",
        });
    }

    let alg_id = u32::from_le_bytes([hdr[12], hdr[13], hdr[14], hdr[15]]);
    let algorithm = match alg_id {
        3 => CompressionAlgorithm::Xpress,
        4 => CompressionAlgorithm::Zstd,
        _ => {
            return Err(BakError::UnsupportedFeature {
                detail: "only MSSQLBAK compression algorithms 3 (MS-XCA XPRESS) and 4 (ZSTD) are supported",
            });
        }
    };

    Ok(ContainerFormat::MssqlBakV2 { version, algorithm })
}

impl BakContainer {
    /// Parse and index the top-level container structure of `data`.
    ///
    /// Does not decompress chunk payloads; validates all chunk boundaries, `SFMB` blocks, and
    /// seek-index entries up front using checked arithmetic.
    ///
    /// # Errors
    /// Returns [`BakError`] if the container header, chunk framing, or bomb caps are violated.
    pub fn parse(data: &[u8]) -> BakResult<Self> {
        let format = detect_format(data)?;
        match format {
            ContainerFormat::MtfUncompressed => Ok(Self {
                format,
                chunks: Vec::new(),
                seek_index: Vec::new(),
                total_uncompressed_bytes: u64::try_from(data.len()).map_err(|_| {
                    BakError::Overflow {
                        context: "mtf_total_len",
                    }
                })?,
            }),
            ContainerFormat::MssqlBakV2 { .. } => Self::parse_mssqlbak_v2(data, format),
        }
    }

    #[allow(clippy::too_many_lines)]
    fn parse_mssqlbak_v2(data: &[u8], format: ContainerFormat) -> BakResult<Self> {
        if data.len() < MSSQLBAK_HEADER_SIZE {
            return Err(BakError::UnexpectedEof {
                context: "mssqlbak_v2_header",
                offset: 0,
                needed: MSSQLBAK_HEADER_SIZE,
            });
        }

        let max_chunk_output = match format {
            ContainerFormat::MssqlBakV2 { algorithm, .. } => algorithm.max_chunk_output(),
            ContainerFormat::MtfUncompressed => MAX_XPRESS_CHUNK_OUTPUT,
        };

        let mut chunks = Vec::new();
        let mut seek_index = Vec::new();
        let mut off = MSSQLBAK_HEADER_SIZE;
        let mut uncomp_off = 0u64;

        while off < data.len() {
            if chunks.len() >= MAX_CHUNKS {
                return Err(BakError::DecompressionBomb {
                    context: "mssqlbak_chunk_count",
                    actual: chunks.len(),
                    limit: MAX_CHUNKS,
                });
            }

            // Uncompressed 4 KiB Soft Filemark Block (`SFMB`) separating compressed segments.
            let magic_end = off.checked_add(4).ok_or(BakError::Overflow {
                context: "mssqlbak_magic_end",
            })?;
            if data.get(off..magic_end) == Some(SFMB_MAGIC.as_slice()) {
                let end = off
                    .checked_add(TAPE_BLOCK_ALIGN)
                    .ok_or(BakError::Overflow {
                        context: "sfmb_block_end",
                    })?;
                if end > data.len() {
                    return Err(BakError::UnexpectedEof {
                        context: "mssqlbak_sfmb",
                        offset: off,
                        needed: TAPE_BLOCK_ALIGN,
                    });
                }
                chunks.push(CompressedChunkDesc {
                    index: chunks.len(),
                    kind: ChunkKind::Sfmb,
                    payload_offset: off,
                    payload_len: TAPE_BLOCK_ALIGN,
                    uncompressed_offset: uncomp_off,
                    uncompressed_len: TAPE_BLOCK_ALIGN,
                });
                let sfmb_u64 = u64::try_from(TAPE_BLOCK_ALIGN).map_err(|_| BakError::Overflow {
                    context: "sfmb_align_u64",
                })?;
                uncomp_off = uncomp_off.checked_add(sfmb_u64).ok_or(BakError::Overflow {
                    context: "sfmb_uncomp_off",
                })?;
                off = end;
                continue;
            }

            // Read 4-byte chunk control word.
            let w0_bytes = data.get(off..magic_end).ok_or(BakError::UnexpectedEof {
                context: "mssqlbak_chunk_control",
                offset: off,
                needed: 4,
            })?;
            let w0 = u32::from_le_bytes([w0_bytes[0], w0_bytes[1], w0_bytes[2], w0_bytes[3]]);
            let flags = u8::try_from(w0 & 0xff).map_err(|_| BakError::Overflow {
                context: "chunk_flags",
            })?;
            let uncomp_sectors =
                usize::try_from((w0 >> 8) & 0xff).map_err(|_| BakError::Overflow {
                    context: "chunk_uncomp_sectors",
                })?;
            let comp_len =
                usize::try_from((w0 >> 16) & 0xffff).map_err(|_| BakError::Overflow {
                    context: "chunk_comp_len",
                })?;

            match flags {
                FLAG_COMPRESSED_CHUNK => {
                    let uncomp_len =
                        uncomp_sectors
                            .checked_mul(SECTOR_SIZE)
                            .ok_or(BakError::Overflow {
                                context: "chunk_uncomp_len",
                            })?;
                    if uncomp_len == 0 || uncomp_len > max_chunk_output {
                        return Err(BakError::DecompressionBomb {
                            context: "mssqlbak_chunk_uncomp_len",
                            actual: uncomp_len,
                            limit: max_chunk_output,
                        });
                    }
                    let payload_offset =
                        off.checked_add(CHUNK_HEADER_SIZE)
                            .ok_or(BakError::Overflow {
                                context: "chunk_payload_offset",
                            })?;
                    let next_off =
                        payload_offset
                            .checked_add(comp_len)
                            .ok_or(BakError::Overflow {
                                context: "chunk_payload_end",
                            })?;
                    if next_off > data.len() {
                        return Err(BakError::UnexpectedEof {
                            context: "mssqlbak_compressed_chunk",
                            offset: payload_offset,
                            needed: comp_len,
                        });
                    }
                    chunks.push(CompressedChunkDesc {
                        index: chunks.len(),
                        kind: ChunkKind::Compressed,
                        payload_offset,
                        payload_len: comp_len,
                        uncompressed_offset: uncomp_off,
                        uncompressed_len: uncomp_len,
                    });
                    let uncomp_u64 = u64::try_from(uncomp_len).map_err(|_| BakError::Overflow {
                        context: "chunk_uncomp_u64",
                    })?;
                    uncomp_off = uncomp_off
                        .checked_add(uncomp_u64)
                        .ok_or(BakError::Overflow {
                            context: "chunk_uncomp_off",
                        })?;
                    off = next_off;
                }
                FLAG_UNCOMPRESSED_CHUNK => {
                    let uncomp_len =
                        uncomp_sectors
                            .checked_mul(SECTOR_SIZE)
                            .ok_or(BakError::Overflow {
                                context: "raw_chunk_uncomp_len",
                            })?;
                    if uncomp_len == 0 || uncomp_len > max_chunk_output {
                        return Err(BakError::DecompressionBomb {
                            context: "mssqlbak_raw_chunk_len",
                            actual: uncomp_len,
                            limit: max_chunk_output,
                        });
                    }
                    let payload_offset =
                        off.checked_add(CHUNK_HEADER_SIZE)
                            .ok_or(BakError::Overflow {
                                context: "raw_chunk_payload_offset",
                            })?;
                    let next_off =
                        payload_offset
                            .checked_add(uncomp_len)
                            .ok_or(BakError::Overflow {
                                context: "raw_chunk_payload_end",
                            })?;
                    if next_off > data.len() {
                        return Err(BakError::UnexpectedEof {
                            context: "mssqlbak_uncompressed_chunk",
                            offset: payload_offset,
                            needed: uncomp_len,
                        });
                    }
                    chunks.push(CompressedChunkDesc {
                        index: chunks.len(),
                        kind: ChunkKind::Uncompressed,
                        payload_offset,
                        payload_len: uncomp_len,
                        uncompressed_offset: uncomp_off,
                        uncompressed_len: uncomp_len,
                    });
                    let uncomp_u64 = u64::try_from(uncomp_len).map_err(|_| BakError::Overflow {
                        context: "raw_chunk_uncomp_u64",
                    })?;
                    uncomp_off = uncomp_off
                        .checked_add(uncomp_u64)
                        .ok_or(BakError::Overflow {
                            context: "raw_chunk_uncomp_off",
                        })?;
                    off = next_off;
                }
                FLAG_SEGMENT_END => {
                    // Advance to next 4 KiB tape-block boundary (strictly advancing).
                    off = align_up_strict(off, TAPE_BLOCK_ALIGN)?;
                }
                FLAG_SEGMENT_END_WITH_INDEX => {
                    let entries_end = parse_seek_index_trailer(data, off, &mut seek_index)?;
                    // Advance strictly past the entire seek-index payload to the next 4 KiB
                    // boundary (`entries_end >= off + 40`, so `next_off >= entries_end > off`),
                    // preventing overlapping 0x2c trailers from re-parsing the same bytes.
                    let next_off =
                        align_up_strict(entries_end.saturating_sub(1), TAPE_BLOCK_ALIGN)?;
                    if next_off < entries_end || next_off <= off {
                        return Err(BakError::InvalidContainer {
                            offset: off,
                            detail: "seek-index trailer failed to advance past its own payload",
                        });
                    }
                    off = next_off;
                }
                0 => {
                    // Trailing zero-padding to the next 4 KiB boundary or EOF.
                    let next = align_up_strict(off, TAPE_BLOCK_ALIGN)?.min(data.len());
                    if data
                        .get(off..next)
                        .is_some_and(|pad| pad.iter().all(|&b| b == 0))
                    {
                        off = next;
                    } else {
                        return Err(BakError::InvalidContainer {
                            offset: off,
                            detail: "unexpected zero chunk control byte followed by non-zero data",
                        });
                    }
                }
                _ => {
                    return Err(BakError::InvalidContainer {
                        offset: off,
                        detail: "unrecognized MSSQLBAK v2 chunk control flag",
                    });
                }
            }
        }

        Ok(Self {
            format,
            chunks,
            seek_index,
            total_uncompressed_bytes: uncomp_off,
        })
    }

    /// Decompress a contiguous slice of chunks `[start_chunk..end_chunk)` into `out`.
    ///
    /// # Errors
    /// Returns [`BakError`] if the range is invalid, any chunk fails decompression, or
    /// `max_output_bytes` is exceeded.
    pub fn decompress_chunk_range(
        &self,
        data: &[u8],
        start_chunk: usize,
        end_chunk: usize,
        max_output_bytes: usize,
        decoder: &mut XpressHuffmanDecoder,
        out: &mut Vec<u8>,
    ) -> BakResult<()> {
        let slice = self
            .chunks
            .get(start_chunk..end_chunk)
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "chunk range out of bounds",
            })?;

        let mut expected_total = 0usize;
        for chunk in slice {
            expected_total =
                expected_total
                    .checked_add(chunk.uncompressed_len)
                    .ok_or(BakError::Overflow {
                        context: "chunk_range_total",
                    })?;
            if expected_total > max_output_bytes {
                return Err(BakError::DecompressionBomb {
                    context: "mssqlbak_chunk_range",
                    actual: expected_total,
                    limit: max_output_bytes,
                });
            }
        }

        out.clear();
        out.reserve(expected_total);

        let max_chunk_uncomp = slice
            .iter()
            .filter(|c| c.kind == ChunkKind::Compressed)
            .map(|c| c.uncompressed_len)
            .max()
            .unwrap_or(0);
        let mut chunk_scratch = Vec::with_capacity(max_chunk_uncomp);

        let algorithm = match self.format {
            ContainerFormat::MssqlBakV2 { algorithm, .. } => algorithm,
            ContainerFormat::MtfUncompressed => {
                return Err(BakError::InvalidContainer {
                    offset: 0,
                    detail: "decompress_chunk_range called on uncompressed MTF container",
                });
            }
        };
        let mut zstd_decoder = if algorithm == CompressionAlgorithm::Zstd {
            Some(ZstdChunkDecoder::new())
        } else {
            None
        };

        for chunk in slice {
            let payload_end =
                chunk
                    .payload_offset
                    .checked_add(chunk.payload_len)
                    .ok_or(BakError::Overflow {
                        context: "mssqlbak_chunk_payload_end",
                    })?;
            let payload =
                data.get(chunk.payload_offset..payload_end)
                    .ok_or(BakError::UnexpectedEof {
                        context: "mssqlbak_chunk_payload",
                        offset: chunk.payload_offset,
                        needed: chunk.payload_len,
                    })?;

            match chunk.kind {
                ChunkKind::Compressed => {
                    match algorithm {
                        CompressionAlgorithm::Xpress => {
                            decoder.decompress_into(
                                payload,
                                chunk.uncompressed_len,
                                &mut chunk_scratch,
                            )?;
                        }
                        CompressionAlgorithm::Zstd => {
                            if let Some(zstd) = zstd_decoder.as_mut() {
                                zstd.decompress_into(
                                    payload,
                                    chunk.uncompressed_len,
                                    &mut chunk_scratch,
                                )?;
                            }
                        }
                    }
                    out.extend_from_slice(&chunk_scratch);
                }
                ChunkKind::Uncompressed | ChunkKind::Sfmb => {
                    out.extend_from_slice(payload);
                }
            }
        }

        Ok(())
    }
}

fn parse_seek_index_trailer(
    data: &[u8],
    off: usize,
    seek_index: &mut Vec<SeekIndexEntry>,
) -> BakResult<usize> {
    // 0x2c trailer layout observed in SQL Server 2022 MSSQLBAK v2:
    //   +0..24  : trailer header (0x2c, zeros)
    //   +24..28 : version / flags (0x0001_0001)
    //   +28..32 : entry_count (u32 LE)
    //   +32..36 : pad_bytes (u32 LE)
    //   +36..40 : checksum (u32 LE)
    //   +40..   : entry_count * (uncompressed_offset: u64 LE, compressed_offset: u64 LE)
    let hdr_end = off.checked_add(40).ok_or(BakError::Overflow {
        context: "seek_index_header_end",
    })?;
    let hdr = data.get(off..hdr_end).ok_or(BakError::UnexpectedEof {
        context: "mssqlbak_seek_index_header",
        offset: off,
        needed: 40,
    })?;

    let count = usize::try_from(u32::from_le_bytes([hdr[28], hdr[29], hdr[30], hdr[31]])).map_err(
        |_| BakError::Overflow {
            context: "seek_index_count",
        },
    )?;
    let cumulative = seek_index
        .len()
        .checked_add(count)
        .ok_or(BakError::Overflow {
            context: "seek_index_cumulative",
        })?;
    if cumulative > MAX_SEEK_INDEX_ENTRIES {
        return Err(BakError::DecompressionBomb {
            context: "mssqlbak_seek_index",
            actual: cumulative,
            limit: MAX_SEEK_INDEX_ENTRIES,
        });
    }

    let entries_bytes = count.checked_mul(16).ok_or(BakError::Overflow {
        context: "seek_index_bytes",
    })?;
    let entries_end = hdr_end
        .checked_add(entries_bytes)
        .ok_or(BakError::Overflow {
            context: "seek_index_end",
        })?;
    let raw = data
        .get(hdr_end..entries_end)
        .ok_or(BakError::UnexpectedEof {
            context: "mssqlbak_seek_index_entries",
            offset: hdr_end,
            needed: entries_bytes,
        })?;

    for pair in raw.as_chunks::<16>().0 {
        let uncompressed_offset = u64::from_le_bytes([
            pair[0], pair[1], pair[2], pair[3], pair[4], pair[5], pair[6], pair[7],
        ]);
        let compressed_offset = u64::from_le_bytes([
            pair[8], pair[9], pair[10], pair[11], pair[12], pair[13], pair[14], pair[15],
        ]);
        seek_index.push(SeekIndexEntry {
            uncompressed_offset,
            compressed_offset,
        });
    }

    Ok(entries_end)
}

fn align_up_strict(offset: usize, align: usize) -> BakResult<usize> {
    let rem = offset % align;
    let delta = if rem == 0 { align } else { align - rem };
    offset.checked_add(delta).ok_or(BakError::Overflow {
        context: "align_up_strict",
    })
}

/// Decompress an entire `MSSQLBAK` v2 container into an uncompressed MTF byte buffer, enforcing
/// `max_output_bytes` as a decompression-bomb cap.
///
/// # Errors
/// Returns [`BakError`] if `data` is not a valid `MSSQLBAK` v2 XPRESS container or exceeds
/// `max_output_bytes`.
pub fn decompress_mssqlbak_v2(data: &[u8], max_output_bytes: usize) -> BakResult<Vec<u8>> {
    let container = BakContainer::parse(data)?;
    if !matches!(container.format, ContainerFormat::MssqlBakV2 { .. }) {
        return Err(BakError::InvalidContainer {
            offset: 0,
            detail: "expected MSSQLBAK v2 container",
        });
    }
    let total =
        usize::try_from(container.total_uncompressed_bytes).map_err(|_| BakError::Overflow {
            context: "mssqlbak_total_usize",
        })?;
    if total > max_output_bytes {
        return Err(BakError::DecompressionBomb {
            context: "mssqlbak_total_output",
            actual: total,
            limit: max_output_bytes,
        });
    }

    let mut decoder = XpressHuffmanDecoder::new();
    let mut out = Vec::with_capacity(total);
    container.decompress_chunk_range(
        data,
        0,
        container.chunks.len(),
        max_output_bytes,
        &mut decoder,
        &mut out,
    )?;
    Ok(out)
}

/// Validated decompression budget plan for an `MSSQLBAK` v2 container.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct V2DecompressionPlan {
    pub(crate) algorithm: CompressionAlgorithm,
    pub(crate) total_uncompressed: usize,
    pub(crate) max_chunk_uncomp: usize,
    pub(crate) total_with_scratch: usize,
}

impl BakContainer {
    /// Validate that this container is `MSSQLBAK` v2, enforce `max_output_bytes`, verify that the
    /// checked sum of chunk uncompressed lengths matches `total_uncompressed_bytes` and fits
    /// within `max_output_bytes`, and compute the total output and chunk-scratch reservation sizes.
    pub(crate) fn plan_v2_decompression(
        &self,
        max_output_bytes: usize,
    ) -> BakResult<V2DecompressionPlan> {
        let algorithm = match self.format {
            ContainerFormat::MssqlBakV2 { algorithm, .. } => algorithm,
            ContainerFormat::MtfUncompressed => {
                return Err(BakError::InvalidContainer {
                    offset: 0,
                    detail: "expected MSSQLBAK v2 container",
                });
            }
        };
        let total_uncompressed =
            usize::try_from(self.total_uncompressed_bytes).map_err(|_| BakError::Overflow {
                context: "mssqlbak_budgeted_total",
            })?;
        if total_uncompressed > max_output_bytes {
            return Err(BakError::DecompressionBomb {
                context: "mssqlbak_budgeted_total",
                actual: total_uncompressed,
                limit: max_output_bytes,
            });
        }

        let max_chunk_output = algorithm.max_chunk_output();
        let mut chunk_sum = 0usize;
        let mut max_chunk_uncomp = 0usize;
        for chunk in &self.chunks {
            if matches!(chunk.kind, ChunkKind::Uncompressed | ChunkKind::Sfmb)
                && chunk.payload_len != chunk.uncompressed_len
            {
                return Err(BakError::InvalidContainer {
                    offset: chunk.payload_offset,
                    detail: "uncompressed chunk payload_len does not match uncompressed_len",
                });
            }
            if chunk.kind == ChunkKind::Compressed && chunk.uncompressed_len > max_chunk_output {
                return Err(BakError::DecompressionBomb {
                    context: "mssqlbak_budgeted_chunk_len",
                    actual: chunk.uncompressed_len,
                    limit: max_chunk_output,
                });
            }
            chunk_sum =
                chunk_sum
                    .checked_add(chunk.uncompressed_len)
                    .ok_or(BakError::Overflow {
                        context: "mssqlbak_budgeted_chunk_sum",
                    })?;
            if chunk_sum > max_output_bytes {
                return Err(BakError::DecompressionBomb {
                    context: "mssqlbak_budgeted_chunk_sum",
                    actual: chunk_sum,
                    limit: max_output_bytes,
                });
            }
            if chunk.kind == ChunkKind::Compressed {
                max_chunk_uncomp = max_chunk_uncomp.max(chunk.uncompressed_len);
            }
        }

        if chunk_sum != total_uncompressed {
            return Err(BakError::InvalidContainer {
                offset: 0,
                detail: "container total_uncompressed_bytes does not match sum of chunk lengths",
            });
        }

        let total_with_scratch =
            total_uncompressed
                .checked_add(max_chunk_uncomp)
                .ok_or(BakError::Overflow {
                    context: "mssqlbak_budgeted_total_with_scratch",
                })?;

        Ok(V2DecompressionPlan {
            algorithm,
            total_uncompressed,
            max_chunk_uncomp,
            total_with_scratch,
        })
    }
}

/// Decompress a single `MSSQLBAK` v2 chunk from `data` and append its bytes into `out`.
fn decompress_v2_chunk(
    data: &[u8],
    chunk: &CompressedChunkDesc,
    algorithm: CompressionAlgorithm,
    xpress_decoder: &mut XpressHuffmanDecoder,
    zstd_decoder: &mut Option<ZstdChunkDecoder>,
    chunk_scratch: &mut Vec<u8>,
    out: &mut Vec<u8>,
) -> BakResult<()> {
    let payload_end =
        chunk
            .payload_offset
            .checked_add(chunk.payload_len)
            .ok_or(BakError::Overflow {
                context: "mssqlbak_budgeted_chunk_end",
            })?;
    let payload = data
        .get(chunk.payload_offset..payload_end)
        .ok_or(BakError::UnexpectedEof {
            context: "mssqlbak_budgeted_chunk",
            offset: chunk.payload_offset,
            needed: chunk.payload_len,
        })?;
    match chunk.kind {
        ChunkKind::Compressed => {
            match algorithm {
                CompressionAlgorithm::Xpress => {
                    xpress_decoder.decompress_into(
                        payload,
                        chunk.uncompressed_len,
                        chunk_scratch,
                    )?;
                }
                CompressionAlgorithm::Zstd => {
                    if let Some(zstd) = zstd_decoder.as_mut() {
                        zstd.decompress_into(payload, chunk.uncompressed_len, chunk_scratch)?;
                    }
                }
            }
            out.extend_from_slice(chunk_scratch);
        }
        ChunkKind::Uncompressed | ChunkKind::Sfmb => {
            out.extend_from_slice(payload);
        }
    }
    Ok(())
}

/// Decompress an already-parsed `MSSQLBAK` v2 container backed by `Arc<[u8]>` on Tokio's blocking
/// thread pool using a pre-acquired [`BudgetPermit`] covering at least
/// `plan.total_with_scratch + raw_bytes` bytes.
///
/// Ownership of `permit` and `data` is moved into the `spawn_blocking` closure so that dropping or
/// aborting the outer future never releases budget accounting before the blocking thread frees
/// `out`, `chunk_scratch`, and `data`. Inside the closure, `plan.max_chunk_uncomp` is released
/// immediately after dropping `chunk_scratch`, and `raw_bytes` is released immediately after
/// dropping `data`.
pub(crate) async fn decompress_parsed_mssqlbak_v2_with_permit(
    data: Arc<[u8]>,
    container: BakContainer,
    plan: V2DecompressionPlan,
    mut permit: BudgetPermit,
    raw_bytes: usize,
    cancel: &CancellationToken,
) -> BakResult<(BakContainer, Vec<u8>, BudgetPermit)> {
    if cancel.is_cancelled() {
        return Err(BakError::Core(CoreError::Cancelled));
    }

    let required_permit_bytes =
        plan.total_with_scratch
            .checked_add(raw_bytes)
            .ok_or(BakError::Overflow {
                context: "mssqlbak_budgeted_combined_permit",
            })?;
    if permit.bytes() < required_permit_bytes {
        return Err(BakError::Core(CoreError::BudgetExceeded {
            requested: required_permit_bytes,
            capacity: permit.bytes(),
        }));
    }

    let cancel_blocking = cancel.clone();
    tokio::task::spawn_blocking(
        move || -> BakResult<(BakContainer, Vec<u8>, BudgetPermit)> {
            let mut xpress_decoder = XpressHuffmanDecoder::new();
            let mut zstd_decoder = if plan.algorithm == CompressionAlgorithm::Zstd {
                Some(ZstdChunkDecoder::new())
            } else {
                None
            };
            let mut out = Vec::with_capacity(plan.total_uncompressed);
            let mut chunk_scratch = Vec::with_capacity(plan.max_chunk_uncomp);

            for chunk in &container.chunks {
                if cancel_blocking.is_cancelled() {
                    return Err(BakError::Core(CoreError::Cancelled));
                }
                decompress_v2_chunk(
                    &data,
                    chunk,
                    plan.algorithm,
                    &mut xpress_decoder,
                    &mut zstd_decoder,
                    &mut chunk_scratch,
                    &mut out,
                )?;
            }

            // Release temporary chunk-scratch and compressed input reservations right after
            // dropping their buffers inside the blocking closure.
            drop(chunk_scratch);
            if plan.max_chunk_uncomp > 0 {
                permit.release(plan.max_chunk_uncomp)?;
            }
            drop(data);
            if raw_bytes > 0 {
                permit.release(raw_bytes)?;
            }

            Ok((container, out, permit))
        },
    )
    .await
    .map_err(|_| {
        BakError::Core(CoreError::transient(
            "source_mssql_bak",
            "decompression task aborted",
        ))
    })?
}

/// Decompress an already-parsed `MSSQLBAK` v2 container backed by `Arc<[u8]>` into a
/// `ByteBudget`-accounted buffer on Tokio's blocking thread pool while cooperatively observing
/// `cancel`.
///
/// # Errors
/// Returns [`BakError::Core`] on budget, cancellation, or blocking-task abort errors, or
/// [`BakError`] on malformed data or bomb-cap violations.
pub async fn decompress_parsed_mssqlbak_v2_budgeted(
    data: Arc<[u8]>,
    container: BakContainer,
    max_output_bytes: usize,
    budget: &ByteBudget,
    cancel: &CancellationToken,
) -> BakResult<(BakContainer, Vec<u8>, BudgetPermit)> {
    if cancel.is_cancelled() {
        return Err(BakError::Core(CoreError::Cancelled));
    }

    let plan = container.plan_v2_decompression(max_output_bytes)?;
    let permit = budget
        .acquire_cancellable(plan.total_with_scratch, cancel)
        .await?;

    decompress_parsed_mssqlbak_v2_with_permit(data, container, plan, permit, 0, cancel).await
}

/// Decompress an entire `MSSQLBAK` v2 container into a `ByteBudget`-accounted buffer while
/// cooperatively observing `cancel`.
///
/// # Errors
/// Returns [`BakError::Core`] on budget or cancellation errors, or [`BakError`] on malformed data.
pub async fn decompress_mssqlbak_v2_budgeted(
    data: &[u8],
    max_output_bytes: usize,
    budget: &ByteBudget,
    cancel: &CancellationToken,
) -> BakResult<(Vec<u8>, BudgetPermit)> {
    if cancel.is_cancelled() {
        return Err(BakError::Core(CoreError::Cancelled));
    }

    let container = BakContainer::parse(data)?;
    let plan = container.plan_v2_decompression(max_output_bytes)?;

    let mut permit = budget
        .acquire_cancellable(plan.total_with_scratch, cancel)
        .await?;
    let mut xpress_decoder = XpressHuffmanDecoder::new();
    let mut zstd_decoder = if plan.algorithm == CompressionAlgorithm::Zstd {
        Some(ZstdChunkDecoder::new())
    } else {
        None
    };
    let mut out = Vec::with_capacity(plan.total_uncompressed);
    let mut chunk_scratch = Vec::with_capacity(plan.max_chunk_uncomp);

    for chunk in &container.chunks {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        decompress_v2_chunk(
            data,
            chunk,
            plan.algorithm,
            &mut xpress_decoder,
            &mut zstd_decoder,
            &mut chunk_scratch,
            &mut out,
        )?;
        tokio::task::yield_now().await;
    }

    // Release the temporary chunk-scratch reservation now that `chunk_scratch` is no longer needed.
    drop(chunk_scratch);
    if plan.max_chunk_uncomp > 0 {
        permit.release(plan.max_chunk_uncomp)?;
    }

    Ok((out, permit))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_tape_and_mssqlbak_v2_and_rejects_bad_magic() {
        let mut tape = vec![0u8; 64];
        tape[0..4].copy_from_slice(b"TAPE");
        assert_eq!(
            detect_format(&tape).expect("tape"),
            ContainerFormat::MtfUncompressed
        );

        let mut bak = vec![0u8; MSSQLBAK_HEADER_SIZE];
        bak[0..8].copy_from_slice(b"MSSQLBAK");
        bak[8..12].copy_from_slice(&2u32.to_le_bytes());
        bak[12..16].copy_from_slice(&3u32.to_le_bytes());
        assert_eq!(
            detect_format(&bak).expect("mssqlbak v2"),
            ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            }
        );

        assert!(matches!(
            detect_format(b"NOPE012345678901"),
            Err(BakError::InvalidContainer { .. })
        ));
    }

    #[test]
    fn rejects_unsupported_version_and_algorithm() {
        let mut bak = vec![0u8; 32];
        bak[0..8].copy_from_slice(b"MSSQLBAK");
        bak[8..12].copy_from_slice(&99u32.to_le_bytes());
        bak[12..16].copy_from_slice(&3u32.to_le_bytes());
        assert!(matches!(
            detect_format(&bak),
            Err(BakError::UnsupportedFeature { .. })
        ));

        bak[8..12].copy_from_slice(&2u32.to_le_bytes());
        bak[12..16].copy_from_slice(&4u32.to_le_bytes());
        assert_eq!(
            detect_format(&bak).expect("mssqlbak v2 zstd"),
            ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Zstd,
            }
        );

        bak[12..16].copy_from_slice(&99u32.to_le_bytes());
        assert!(matches!(
            detect_format(&bak),
            Err(BakError::UnsupportedFeature { .. })
        ));
    }

    #[test]
    fn parses_synthetic_uncompressed_chunk_and_sfmb() {
        let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&3u32.to_le_bytes());

        // One uncompressed 512-byte chunk (flags = 0x20, sectors = 1).
        let w0: u32 = u32::from(FLAG_UNCOMPRESSED_CHUNK) | (1u32 << 8);
        buf.extend_from_slice(&w0.to_le_bytes());
        buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        let payload = vec![0xABu8; 512];
        buf.extend_from_slice(&payload);
        // Segment end marker (0x24) padded to 4096.
        buf.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
        buf.resize(4096, 0);
        // Followed by one 4096-byte SFMB.
        let mut sfmb = vec![0u8; 4096];
        sfmb[0..4].copy_from_slice(b"SFMB");
        buf.extend_from_slice(&sfmb);

        let c = BakContainer::parse(&buf).expect("parse synthetic container");
        assert_eq!(c.chunks.len(), 2);
        assert_eq!(c.total_uncompressed_bytes, 512 + 4096);

        let out = decompress_mssqlbak_v2(&buf, 1024 * 1024).expect("decompress");
        assert_eq!(out.len(), 512 + 4096);
        assert_eq!(&out[0..512], payload.as_slice());
        assert_eq!(&out[512..516], b"SFMB");
    }

    #[test]
    fn overlapping_seek_index_trailers_cannot_reparse_or_amplify_memory() {
        // Construct an MSSQLBAK v2 buffer where a 0x2c trailer at 0x1e0 declares 600 entries
        // (40 + 600*16 = 9640 bytes, spanning past 0x1000 and 0x2000 into 0x2788 -> aligned to 0x3000),
        // and plant a second forged 0x2c trailer at 0x1000 inside the first trailer's payload.
        let mut buf = vec![0u8; 0x3000];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&3u32.to_le_bytes());

        // First trailer at 0x1e0 with 600 entries.
        buf[0x1e0] = FLAG_SEGMENT_END_WITH_INDEX;
        buf[0x1e0 + 28..0x1e0 + 32].copy_from_slice(&600u32.to_le_bytes());

        // Plant a second overlapping 0x2c trailer at 0x1000 claiming 999_999 entries.
        // Without advancing past `entries_end`, the parser would step to 0x1000 and re-parse this!
        buf[0x1000] = FLAG_SEGMENT_END_WITH_INDEX;
        buf[0x1000 + 28..0x1000 + 32].copy_from_slice(&999_999u32.to_le_bytes());

        let parsed = BakContainer::parse(&buf).expect("advances cleanly past first trailer");
        assert_eq!(parsed.seek_index.len(), 600);
    }

    #[test]
    fn truncated_seek_index_trailer_fails_closed_and_cumulative_cap_enforced() {
        // Truncated 0x2c header (< 40 bytes remaining) must fail with UnexpectedEof.
        let mut trunc = vec![0u8; MSSQLBAK_HEADER_SIZE + 16];
        trunc[0..8].copy_from_slice(b"MSSQLBAK");
        trunc[8..12].copy_from_slice(&2u32.to_le_bytes());
        trunc[12..16].copy_from_slice(&3u32.to_le_bytes());
        trunc[MSSQLBAK_HEADER_SIZE] = FLAG_SEGMENT_END_WITH_INDEX;
        assert!(matches!(
            BakContainer::parse(&trunc),
            Err(BakError::UnexpectedEof { .. })
        ));

        // Direct cumulative-cap check on `parse_seek_index_trailer`.
        let mut hdr = vec![0u8; 40 + 16];
        hdr[0] = FLAG_SEGMENT_END_WITH_INDEX;
        hdr[28..32].copy_from_slice(&1u32.to_le_bytes());
        let mut seek_index = vec![
            SeekIndexEntry {
                uncompressed_offset: 0,
                compressed_offset: 0,
            };
            MAX_SEEK_INDEX_ENTRIES
        ];
        assert!(matches!(
            parse_seek_index_trailer(&hdr, 0, &mut seek_index),
            Err(BakError::DecompressionBomb { .. })
        ));
    }

    #[tokio::test]
    async fn budgeted_v2_decompress_rejects_uncompressed_tape_input() {
        let mut tape = vec![0u8; 64];
        tape[0..4].copy_from_slice(b"TAPE");
        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let cancel = CancellationToken::new();
        assert!(matches!(
            decompress_mssqlbak_v2_budgeted(&tape, 1024 * 1024, &budget, &cancel).await,
            Err(BakError::InvalidContainer { .. })
        ));
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn decompresses_real_zstd_mssqlbak_v2_container_and_rejects_bomb() {
        use ruzstd::encoding::{CompressionLevel, compress_to_vec};

        let mut chunk1_plain = vec![0x5Au8; 16 * 512]; // 8 KiB
        chunk1_plain[0..4].copy_from_slice(b"TAPE");
        let chunk2_plain = vec![0xA5u8; 16 * 512]; // 8 KiB
        let comp1 = compress_to_vec(chunk1_plain.as_slice(), CompressionLevel::Fastest);
        let comp2 = compress_to_vec(chunk2_plain.as_slice(), CompressionLevel::Fastest);

        let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&4u32.to_le_bytes()); // algorithm 4 = ZSTD

        for comp in [&comp1, &comp2] {
            let comp_len = u32::try_from(comp.len()).expect("comp len fits u16");
            let w0: u32 = u32::from(FLAG_COMPRESSED_CHUNK) | (16u32 << 8) | (comp_len << 16);
            buf.extend_from_slice(&w0.to_le_bytes());
            buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            buf.extend_from_slice(comp);
        }
        buf.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
        let aligned = align_up_strict(buf.len() - 1, TAPE_BLOCK_ALIGN).expect("align");
        buf.resize(aligned, 0);

        let container = BakContainer::parse(&buf).expect("parse zstd container");
        assert_eq!(
            container.format,
            ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Zstd,
            }
        );
        assert_eq!(container.chunks.len(), 2);
        assert_eq!(container.total_uncompressed_bytes, 16_384);

        let decoded = decompress_mssqlbak_v2(&buf, 1024 * 1024).expect("sync zstd decode");
        assert_eq!(&decoded[0..8192], chunk1_plain.as_slice());
        assert_eq!(&decoded[8192..16384], chunk2_plain.as_slice());

        // Budgeted async decompression reserves and releases cleanly.
        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let cancel = CancellationToken::new();
        let (budgeted, permit) =
            decompress_mssqlbak_v2_budgeted(&buf, 1024 * 1024, &budget, &cancel)
                .await
                .expect("budgeted zstd decode");
        assert_eq!(budgeted, decoded);
        assert_eq!(permit.bytes(), 16_384);
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);

        // Bomb cap: claiming 1 sector (512 B) when payload actually decompresses to 8192 B fails.
        let mut bomb = vec![0u8; MSSQLBAK_HEADER_SIZE];
        bomb[0..8].copy_from_slice(b"MSSQLBAK");
        bomb[8..12].copy_from_slice(&2u32.to_le_bytes());
        bomb[12..16].copy_from_slice(&4u32.to_le_bytes());
        let comp_len = u32::try_from(comp1.len()).expect("comp len");
        let lie_w0: u32 = u32::from(FLAG_COMPRESSED_CHUNK) | (1u32 << 8) | (comp_len << 16);
        bomb.extend_from_slice(&lie_w0.to_le_bytes());
        bomb.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        bomb.extend_from_slice(&comp1);
        assert!(matches!(
            decompress_mssqlbak_v2(&bomb, 1024 * 1024),
            Err(BakError::DecompressionBomb { .. })
        ));
    }

    fn build_multi_chunk_xpress_bak(num_chunks: usize, chunk_sectors: u32) -> (Vec<u8>, Vec<u8>) {
        let chunk_len = usize::try_from(chunk_sectors).expect("usize") * SECTOR_SIZE;
        // Single-symbol canonical Huffman table: 'A' has 1-bit code `0`.
        let mut table = [0u8; 256];
        let sym = usize::from(b'A');
        let byte_idx = sym / 2;
        if sym % 2 == 0 {
            table[byte_idx] |= 1;
        } else {
            table[byte_idx] |= 1 << 4;
        }
        let mut payload = table.to_vec();
        // `chunk_len` zero bits = `chunk_len / 8` zero bytes, plus 4 trailing bytes for bitbuf load.
        payload.resize(table.len() + (chunk_len / 8) + 4, 0);
        let comp_len = u32::try_from(payload.len()).expect("payload len fits u16");

        let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&3u32.to_le_bytes()); // XPRESS

        for _ in 0..num_chunks {
            let w0: u32 =
                u32::from(FLAG_COMPRESSED_CHUNK) | (chunk_sectors << 8) | (comp_len << 16);
            buf.extend_from_slice(&w0.to_le_bytes());
            buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            buf.extend_from_slice(&payload);
        }
        buf.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
        let aligned = align_up_strict(buf.len() - 1, TAPE_BLOCK_ALIGN).expect("align");
        buf.resize(aligned, 0);

        let expected = vec![b'A'; chunk_len * num_chunks];
        (buf, expected)
    }

    fn build_multi_chunk_zstd_bak(num_chunks: usize, chunk_sectors: u32) -> (Vec<u8>, Vec<u8>) {
        use ruzstd::encoding::{CompressionLevel, compress_to_vec};

        let chunk_len = usize::try_from(chunk_sectors).expect("usize") * SECTOR_SIZE;
        let mut plain = vec![0u8; chunk_len];
        for (i, b) in plain.iter_mut().enumerate() {
            *b = u8::try_from((i * 31 + 17) & 0xff).expect("u8");
        }
        let comp = compress_to_vec(plain.as_slice(), CompressionLevel::Fastest);
        let comp_len = u32::try_from(comp.len()).expect("comp len fits u16");

        let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&4u32.to_le_bytes()); // ZSTD

        for _ in 0..num_chunks {
            let w0: u32 =
                u32::from(FLAG_COMPRESSED_CHUNK) | (chunk_sectors << 8) | (comp_len << 16);
            buf.extend_from_slice(&w0.to_le_bytes());
            buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            buf.extend_from_slice(&comp);
        }
        buf.extend_from_slice(&u32::from(FLAG_SEGMENT_END).to_le_bytes());
        let aligned = align_up_strict(buf.len() - 1, TAPE_BLOCK_ALIGN).expect("align");
        buf.resize(aligned, 0);

        let mut expected = Vec::with_capacity(chunk_len * num_chunks);
        for _ in 0..num_chunks {
            expected.extend_from_slice(&plain);
        }
        (buf, expected)
    }

    #[tokio::test(flavor = "current_thread")]
    async fn parsed_and_slice_v2_decompress_allow_concurrent_heartbeat_and_cancel_cleanly() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let fixtures = [
            build_multi_chunk_xpress_bak(32, 16), // 32 * 8 KiB = 256 KiB XPRESS
            build_multi_chunk_zstd_bak(32, 16),   // 32 * 8 KiB = 256 KiB ZSTD
        ];

        for (bak, expected) in fixtures {
            let budget = ByteBudget::new(8 * 1024 * 1024).expect("budget");
            let cancel = CancellationToken::new();

            // 1. Offloaded `decompress_parsed_mssqlbak_v2_budgeted` lets a concurrent heartbeat
            //    task run on the single-threaded runtime while the blocking pool decompresses.
            let done = Arc::new(AtomicBool::new(false));
            let ticks = Arc::new(AtomicUsize::new(0));
            let done_hb = Arc::clone(&done);
            let ticks_hb = Arc::clone(&ticks);
            let hb = tokio::spawn(async move {
                while !done_hb.load(Ordering::Relaxed) {
                    ticks_hb.fetch_add(1, Ordering::Relaxed);
                    tokio::task::yield_now().await;
                }
            });

            let container = BakContainer::parse(&bak).expect("parse container");
            let raw: Arc<[u8]> = Arc::from(bak.as_slice());
            let (returned_container, decoded, permit) = decompress_parsed_mssqlbak_v2_budgeted(
                raw,
                container,
                8 * 1024 * 1024,
                &budget,
                &cancel,
            )
            .await
            .expect("parsed budgeted decompress");
            done.store(true, Ordering::Relaxed);
            hb.await.expect("heartbeat task");

            assert!(
                ticks.load(Ordering::Relaxed) > 0,
                "heartbeat task must tick while blocking decompression runs"
            );
            assert_eq!(returned_container.chunks.len(), 32);
            assert_eq!(decoded, expected);
            assert_eq!(permit.bytes(), expected.len());
            drop(permit);
            assert_eq!(budget.stats().in_use, 0);

            // 2. Slice-based `decompress_mssqlbak_v2_budgeted` yields cooperatively per chunk.
            let done_slice = Arc::new(AtomicBool::new(false));
            let ticks_slice = Arc::new(AtomicUsize::new(0));
            let done_hb2 = Arc::clone(&done_slice);
            let ticks_hb2 = Arc::clone(&ticks_slice);
            let hb2 = tokio::spawn(async move {
                while !done_hb2.load(Ordering::Relaxed) {
                    ticks_hb2.fetch_add(1, Ordering::Relaxed);
                    tokio::task::yield_now().await;
                }
            });

            let (slice_decoded, slice_permit) =
                decompress_mssqlbak_v2_budgeted(&bak, 8 * 1024 * 1024, &budget, &cancel)
                    .await
                    .expect("slice budgeted decompress");
            done_slice.store(true, Ordering::Relaxed);
            hb2.await.expect("slice heartbeat task");

            assert!(
                ticks_slice.load(Ordering::Relaxed) >= 32,
                "heartbeat task must tick cooperatively across chunks"
            );
            assert_eq!(slice_decoded, expected);
            assert_eq!(slice_permit.bytes(), expected.len());
            drop(slice_permit);
            assert_eq!(budget.stats().in_use, 0);

            // 3. Cancellation stops slice decompression mid-flight and releases budget cleanly.
            let mid_cancel = CancellationToken::new();
            let cancel_trigger = mid_cancel.clone();
            let canceller = tokio::spawn(async move {
                cancel_trigger.cancel();
            });
            let slice_err =
                decompress_mssqlbak_v2_budgeted(&bak, 8 * 1024 * 1024, &budget, &mid_cancel).await;
            canceller.await.expect("canceller task");
            assert!(matches!(
                slice_err,
                Err(BakError::Core(CoreError::Cancelled))
            ));
            assert_eq!(budget.stats().in_use, 0);

            // 4. Cancellation stops parsed decompression cleanly and leaves budget at zero.
            let parsed_cancel = CancellationToken::new();
            parsed_cancel.cancel();
            let parsed_container = BakContainer::parse(&bak).expect("parse container");
            let parsed_err = decompress_parsed_mssqlbak_v2_budgeted(
                Arc::from(bak.as_slice()),
                parsed_container,
                8 * 1024 * 1024,
                &budget,
                &parsed_cancel,
            )
            .await;
            assert!(matches!(
                parsed_err,
                Err(BakError::Core(CoreError::Cancelled))
            ));
            assert_eq!(budget.stats().in_use, 0);
        }
    }

    #[tokio::test]
    async fn plan_v2_decompression_rejects_forged_chunk_sum_and_length_mismatch() {
        let (bak, _) = build_multi_chunk_zstd_bak(4, 16); // 4 * 8 KiB = 32 KiB
        let valid = BakContainer::parse(&bak).expect("parse valid container");
        assert_eq!(valid.total_uncompressed_bytes, 32 * 1024);

        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let cancel = CancellationToken::new();

        // 1. Forged container where chunk sum (32 KiB) exceeds `total_uncompressed_bytes` (8 KiB),
        //    even though `total_uncompressed_bytes <= max_output_bytes`.
        let mut under_declared = valid.clone();
        under_declared.total_uncompressed_bytes = 8 * 1024;
        assert!(matches!(
            decompress_parsed_mssqlbak_v2_budgeted(
                Arc::from(bak.as_slice()),
                under_declared,
                64 * 1024,
                &budget,
                &cancel,
            )
            .await,
            Err(BakError::InvalidContainer { .. })
        ));
        assert_eq!(budget.stats().peak_in_use, 0);

        // 2. Forged container where chunk sum (32 KiB) exceeds `max_output_bytes` (16 KiB) while
        //    `total_uncompressed_bytes` (8 KiB) claims to be within `max_output_bytes`.
        let mut exceeds_cap = valid.clone();
        exceeds_cap.total_uncompressed_bytes = 8 * 1024;
        assert!(matches!(
            decompress_parsed_mssqlbak_v2_budgeted(
                Arc::from(bak.as_slice()),
                exceeds_cap,
                16 * 1024,
                &budget,
                &cancel,
            )
            .await,
            Err(BakError::DecompressionBomb { .. })
        ));
        assert_eq!(budget.stats().peak_in_use, 0);

        // 3. Forged container where `total_uncompressed_bytes` exceeds chunk sum.
        let mut over_declared = valid.clone();
        over_declared.total_uncompressed_bytes = 64 * 1024;
        assert!(matches!(
            over_declared.plan_v2_decompression(128 * 1024),
            Err(BakError::InvalidContainer { .. })
        ));

        // 4. Forged uncompressed chunk where `payload_len != uncompressed_len`.
        let mut bad_uncomp = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            },
            chunks: vec![CompressedChunkDesc {
                index: 0,
                kind: ChunkKind::Uncompressed,
                payload_offset: MSSQLBAK_HEADER_SIZE,
                payload_len: 4096,
                uncompressed_offset: 0,
                uncompressed_len: 512,
            }],
            seek_index: Vec::new(),
            total_uncompressed_bytes: 512,
        };
        assert!(matches!(
            bad_uncomp.plan_v2_decompression(64 * 1024),
            Err(BakError::InvalidContainer { .. })
        ));
        bad_uncomp.chunks[0].kind = ChunkKind::Sfmb;
        assert!(matches!(
            bad_uncomp.plan_v2_decompression(64 * 1024),
            Err(BakError::InvalidContainer { .. })
        ));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn dropping_parsed_v2_future_mid_flight_releases_budget_only_when_blocking_finishes() {
        use std::time::{Duration, Instant};

        let (bak, _) = build_multi_chunk_zstd_bak(32, 16); // 32 * 8 KiB = 256 KiB
        let container = BakContainer::parse(&bak).expect("parse container");
        let budget = ByteBudget::new(8 * 1024 * 1024).expect("budget");
        let cancel = CancellationToken::new();

        {
            let mut fut = Box::pin(decompress_parsed_mssqlbak_v2_budgeted(
                Arc::from(bak.as_slice()),
                container,
                8 * 1024 * 1024,
                &budget,
                &cancel,
            ));
            // Poll once so the permit is acquired and `spawn_blocking` is launched, then drop the
            // future before completion to simulate `tokio::select!` / timeout abort.
            tokio::select! {
                biased;
                _ = &mut fut => {}
                () = tokio::task::yield_now() => {}
            }
            drop(fut);
        }

        // Wait for the unpreemptable blocking thread to finish and drop its moved `BudgetPermit`.
        let deadline = Instant::now() + Duration::from_secs(2);
        while budget.stats().in_use > 0 {
            assert!(
                Instant::now() < deadline,
                "budget permit leaked after dropping decompression future"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(budget.stats().in_use, 0);
    }
}
