//! Clean-room SQL Server `.bak` container framing (`TAPE` uncompressed MTF and `MSSQLBAK` v2
//! XPRESS-compressed streams).
//!
//! Format details are documented in `docs/formats/mssql-bak-container.md`.

use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

use crate::error::{BakError, BakResult};
use crate::reader::{
    BakReadAt, ReadRange, SliceReader, max_coalesced_span_len_by, next_coalesced_span_by,
    read_range_checked,
};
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

/// Bounded read-scratch buffer size used by [`BakContainer::parse_from_reader`] for container
/// headers, seek-index trailer batches, and trailing zero-padding validation (4 KiB).
pub const CONTAINER_HEADER_READ_BUF_BYTES: usize = TAPE_BLOCK_ALIGN;

/// Maximum inter-chunk byte gap bridged when coalescing consecutive `MSSQLBAK` v2 chunk payload
/// reads (matches the 28-byte [`CHUNK_HEADER_SIZE`] separating adjacent payloads in a segment).
pub const MAX_CHUNK_COALESCE_GAP_BYTES: u64 = CHUNK_HEADER_SIZE as u64;

/// Default upper bound on a single coalesced `MSSQLBAK` v2 chunk payload span read (256 KiB).
pub const DEFAULT_COALESCED_CHUNK_SPAN_BYTES: usize = 256 * 1024;

/// Compute the maximum `comp_scratch` byte length required to coalesce reads across `chunks` when
/// spans are capped at `max_span_bytes` (bridging gaps up to [`MAX_CHUNK_COALESCE_GAP_BYTES`]).
///
/// Always at least the maximum individual `chunk.payload_len` in `chunks`, so single chunks larger
/// than `max_span_bytes` remain fully accounted for under `ByteBudget`.
pub(crate) fn coalesced_chunk_scratch_bytes(
    chunks: &[CompressedChunkDesc],
    max_span_bytes: usize,
) -> BakResult<usize> {
    max_coalesced_span_len_by(
        chunks.len(),
        MAX_CHUNK_COALESCE_GAP_BYTES,
        max_span_bytes,
        |i| {
            let chunk = chunks.get(i).ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "coalesced chunk index out of bounds",
            })?;
            let offset = u64::try_from(chunk.payload_offset).map_err(|_| BakError::Overflow {
                context: "mssqlbak_chunk_payload_offset",
            })?;
            Ok(ReadRange {
                offset,
                len: chunk.payload_len,
            })
        },
    )
}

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
        Self::parse_from_reader(&SliceReader(data), None)
    }

    /// Parse and index the top-level container structure from a random-access [`BakReadAt`] reader
    /// without loading compressed or uncompressed chunk payloads into memory.
    ///
    /// Reads only the 16-byte container magic header, 4-byte chunk control words, `SFMB` markers,
    /// `0x2c` seek-index trailers, and up to 4 KiB trailing zero-padding blocks. Cooperatively
    /// observes `cancel` on every container header block and seek-index batch.
    ///
    /// # Errors
    /// Returns [`BakError`] if reading fails, `cancel` is triggered, or the container header,
    /// chunk framing, or bomb caps are violated.
    pub fn parse_from_reader<R: BakReadAt + ?Sized>(
        reader: &R,
        cancel: Option<&CancellationToken>,
    ) -> BakResult<Self> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(BakError::Core(CoreError::Cancelled));
        }

        let total_len = reader.len();
        if total_len < 4 {
            return Err(BakError::UnexpectedEof {
                context: "container_magic",
                offset: 0,
                needed: 16,
            });
        }

        let prefix_len = usize::try_from(total_len.min(16)).map_err(|_| BakError::Overflow {
            context: "container_magic_len",
        })?;
        let mut magic_buf = [0u8; 16];
        let prefix = magic_buf.get_mut(..prefix_len).ok_or(BakError::Overflow {
            context: "container_magic_slice",
        })?;
        read_range_checked(reader, 0, prefix, "container_magic")?;
        let format = detect_format(prefix)?;

        match format {
            ContainerFormat::MtfUncompressed => Ok(Self {
                format,
                chunks: Vec::new(),
                seek_index: Vec::new(),
                total_uncompressed_bytes: total_len,
            }),
            ContainerFormat::MssqlBakV2 { .. } => {
                Self::parse_mssqlbak_v2_from_reader(reader, format, cancel)
            }
        }
    }

    #[allow(clippy::too_many_lines)]
    fn parse_mssqlbak_v2_from_reader<R: BakReadAt + ?Sized>(
        reader: &R,
        format: ContainerFormat,
        cancel: Option<&CancellationToken>,
    ) -> BakResult<Self> {
        let total_len = reader.len();
        let header_size_u64 =
            u64::try_from(MSSQLBAK_HEADER_SIZE).map_err(|_| BakError::Overflow {
                context: "mssqlbak_header_size_u64",
            })?;
        if total_len < header_size_u64 {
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
        let tape_align_u64 = u64::try_from(TAPE_BLOCK_ALIGN).map_err(|_| BakError::Overflow {
            context: "tape_block_align_u64",
        })?;
        let chunk_header_u64 =
            u64::try_from(CHUNK_HEADER_SIZE).map_err(|_| BakError::Overflow {
                context: "chunk_header_size_u64",
            })?;
        let chunk_ctx = V2ChunkParseContext {
            total_len,
            max_chunk_output,
            chunk_header_u64,
        };

        let mut chunks = Vec::new();
        let mut seek_index = Vec::new();
        let mut off = header_size_u64;
        let mut uncomp_off = 0u64;
        let mut read_scratch = [0u8; CONTAINER_HEADER_READ_BUF_BYTES];

        while off < total_len {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            if chunks.len() >= MAX_CHUNKS {
                return Err(BakError::DecompressionBomb {
                    context: "mssqlbak_chunk_count",
                    actual: chunks.len(),
                    limit: MAX_CHUNKS,
                });
            }

            let off_usize = usize::try_from(off).map_err(|_| BakError::Overflow {
                context: "mssqlbak_offset_usize",
            })?;

            // Read 4-byte marker / chunk control word.
            let mut w0_bytes = [0u8; 4];
            read_range_checked(reader, off, &mut w0_bytes, "mssqlbak_chunk_control")?;

            // Uncompressed 4 KiB Soft Filemark Block (`SFMB`) separating compressed segments.
            if &w0_bytes == SFMB_MAGIC {
                let end = off.checked_add(tape_align_u64).ok_or(BakError::Overflow {
                    context: "sfmb_block_end",
                })?;
                if end > total_len {
                    return Err(BakError::UnexpectedEof {
                        context: "mssqlbak_sfmb",
                        offset: off_usize,
                        needed: TAPE_BLOCK_ALIGN,
                    });
                }
                chunks.push(CompressedChunkDesc {
                    index: chunks.len(),
                    kind: ChunkKind::Sfmb,
                    payload_offset: off_usize,
                    payload_len: TAPE_BLOCK_ALIGN,
                    uncompressed_offset: uncomp_off,
                    uncompressed_len: TAPE_BLOCK_ALIGN,
                });
                uncomp_off = uncomp_off
                    .checked_add(tape_align_u64)
                    .ok_or(BakError::Overflow {
                        context: "sfmb_uncomp_off",
                    })?;
                off = end;
                continue;
            }

            let w0 = u32::from_le_bytes(w0_bytes);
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
                    chunk_ctx.parse_data_chunk(
                        ChunkKind::Compressed,
                        uncomp_sectors,
                        Some(comp_len),
                        &mut off,
                        &mut uncomp_off,
                        &mut chunks,
                    )?;
                }
                FLAG_UNCOMPRESSED_CHUNK => {
                    chunk_ctx.parse_data_chunk(
                        ChunkKind::Uncompressed,
                        uncomp_sectors,
                        None,
                        &mut off,
                        &mut uncomp_off,
                        &mut chunks,
                    )?;
                }
                FLAG_SEGMENT_END => {
                    // Advance to next 4 KiB tape-block boundary (strictly advancing).
                    off = align_up_strict_u64(off, tape_align_u64)?;
                }
                FLAG_SEGMENT_END_WITH_INDEX => {
                    let entries_end = parse_seek_index_trailer_from_reader(
                        reader,
                        off,
                        &mut seek_index,
                        &mut read_scratch,
                        cancel,
                    )?;
                    // Advance strictly past the entire seek-index payload to the next 4 KiB
                    // boundary (`entries_end >= off + 40`, so `next_off >= entries_end > off`),
                    // preventing overlapping 0x2c trailers from re-parsing the same bytes.
                    let next_off =
                        align_up_strict_u64(entries_end.saturating_sub(1), tape_align_u64)?;
                    if next_off < entries_end || next_off <= off {
                        return Err(BakError::InvalidContainer {
                            offset: off_usize,
                            detail: "seek-index trailer failed to advance past its own payload",
                        });
                    }
                    off = next_off;
                }
                0 => {
                    // Trailing zero-padding to the next 4 KiB boundary or EOF.
                    let next = align_up_strict_u64(off, tape_align_u64)?.min(total_len);
                    let pad_len = usize::try_from(next.saturating_sub(off)).map_err(|_| {
                        BakError::Overflow {
                            context: "zero_pad_len",
                        }
                    })?;
                    let pad_buf = read_scratch.get_mut(..pad_len).ok_or(BakError::Overflow {
                        context: "zero_pad_slice",
                    })?;
                    read_range_checked(reader, off, pad_buf, "mssqlbak_zero_padding")?;
                    if pad_buf.iter().all(|&b| b == 0) {
                        off = next;
                    } else {
                        return Err(BakError::InvalidContainer {
                            offset: off_usize,
                            detail: "unexpected zero chunk control byte followed by non-zero data",
                        });
                    }
                }
                _ => {
                    return Err(BakError::InvalidContainer {
                        offset: off_usize,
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

    /// Validate a chunk range `[start_chunk..end_chunk)`, enforce `max_output_bytes`, and
    /// verify that this container uses `MSSQLBAK` v2 framing.
    fn validate_chunk_range(
        &self,
        start_chunk: usize,
        end_chunk: usize,
        max_output_bytes: usize,
        uncompressed_detail: &'static str,
    ) -> BakResult<ValidatedChunkRange<'_>> {
        let chunks = self
            .chunks
            .get(start_chunk..end_chunk)
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "chunk range out of bounds",
            })?;

        let mut expected_total = 0usize;
        for chunk in chunks {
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

        let algorithm = match self.format {
            ContainerFormat::MssqlBakV2 { algorithm, .. } => algorithm,
            ContainerFormat::MtfUncompressed => {
                return Err(BakError::InvalidContainer {
                    offset: 0,
                    detail: uncompressed_detail,
                });
            }
        };

        Ok(ValidatedChunkRange {
            chunks,
            expected_total,
            algorithm,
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
        let validated = self.validate_chunk_range(
            start_chunk,
            end_chunk,
            max_output_bytes,
            "decompress_chunk_range called on uncompressed MTF container",
        )?;

        out.clear();
        out.reserve(validated.expected_total);

        let max_chunk_uncomp = validated
            .chunks
            .iter()
            .filter(|c| c.kind == ChunkKind::Compressed)
            .map(|c| c.uncompressed_len)
            .max()
            .unwrap_or(0);
        let mut chunk_scratch = Vec::with_capacity(max_chunk_uncomp);

        let mut zstd_decoder =
            (validated.algorithm == CompressionAlgorithm::Zstd).then(ZstdChunkDecoder::new);
        let mut decoders = ChunkDecoders {
            algorithm: validated.algorithm,
            xpress: decoder,
            zstd: &mut zstd_decoder,
        };

        for chunk in validated.chunks {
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

            decode_chunk_payload(chunk, payload, &mut decoders, &mut chunk_scratch, out)?;
        }

        Ok(())
    }

    /// Range-read and decompress a contiguous slice of chunks `[start_chunk..end_chunk)` from
    /// `reader` into `out`, reusing caller-provided `ByteBudget`-accounted `comp_scratch` and
    /// `uncomp_scratch` buffers.
    ///
    /// Coalesces adjacent chunks separated by at most [`MAX_CHUNK_COALESCE_GAP_BYTES`] (28-byte
    /// chunk headers) into bounded range reads capped at `comp_scratch.capacity()` (when pre-sized)
    /// or [`DEFAULT_COALESCED_CHUNK_SPAN_BYTES`], then slices each chunk payload from
    /// `comp_scratch` for decoding.
    ///
    /// # Errors
    /// Returns [`BakError`] if the range is invalid, reading fails, cancellation triggers, any
    /// chunk fails decompression, or `max_output_bytes` is exceeded.
    #[allow(clippy::too_many_arguments)]
    pub fn decompress_chunk_range_from_reader<R: BakReadAt + ?Sized>(
        &self,
        reader: &R,
        start_chunk: usize,
        end_chunk: usize,
        max_output_bytes: usize,
        xpress_decoder: &mut XpressHuffmanDecoder,
        zstd_decoder: &mut Option<ZstdChunkDecoder>,
        comp_scratch: &mut Vec<u8>,
        uncomp_scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
        cancel: Option<&CancellationToken>,
    ) -> BakResult<()> {
        let max_span_bytes = if comp_scratch.capacity() > 0 {
            comp_scratch
                .capacity()
                .min(DEFAULT_COALESCED_CHUNK_SPAN_BYTES)
        } else {
            DEFAULT_COALESCED_CHUNK_SPAN_BYTES
        };
        self.decompress_chunk_range_from_reader_with_cap(
            reader,
            start_chunk,
            end_chunk,
            max_output_bytes,
            max_span_bytes,
            xpress_decoder,
            zstd_decoder,
            comp_scratch,
            uncomp_scratch,
            out,
            cancel,
        )
    }

    /// Internal range-read and decompress helper with an explicit `ByteBudget`-planned
    /// `max_span_bytes` cap for coalesced chunk payload reads.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn decompress_chunk_range_from_reader_with_cap<R: BakReadAt + ?Sized>(
        &self,
        reader: &R,
        start_chunk: usize,
        end_chunk: usize,
        max_output_bytes: usize,
        max_span_bytes: usize,
        xpress_decoder: &mut XpressHuffmanDecoder,
        zstd_decoder: &mut Option<ZstdChunkDecoder>,
        comp_scratch: &mut Vec<u8>,
        uncomp_scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
        cancel: Option<&CancellationToken>,
    ) -> BakResult<()> {
        let validated = self.validate_chunk_range(
            start_chunk,
            end_chunk,
            max_output_bytes,
            "decompress_chunk_range_from_reader called on uncompressed MTF container",
        )?;

        out.clear();
        out.reserve(validated.expected_total);

        if validated.algorithm == CompressionAlgorithm::Zstd && zstd_decoder.is_none() {
            *zstd_decoder = Some(ZstdChunkDecoder::new());
        }
        let mut decoders = ChunkDecoders {
            algorithm: validated.algorithm,
            xpress: xpress_decoder,
            zstd: zstd_decoder,
        };

        let mut idx = 0usize;
        while let Some(span) = next_coalesced_span_by(
            validated.chunks.len(),
            idx,
            MAX_CHUNK_COALESCE_GAP_BYTES,
            max_span_bytes,
            |i| {
                let chunk = validated.chunks.get(i).ok_or(BakError::InvalidContainer {
                    offset: 0,
                    detail: "coalesced chunk index out of bounds",
                })?;
                let offset =
                    u64::try_from(chunk.payload_offset).map_err(|_| BakError::Overflow {
                        context: "mssqlbak_chunk_payload_offset",
                    })?;
                Ok(ReadRange {
                    offset,
                    len: chunk.payload_len,
                })
            },
        )? {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            comp_scratch.resize(span.len, 0);
            read_range_checked(
                reader,
                span.offset,
                comp_scratch.as_mut_slice(),
                "mssqlbak_chunk_payload",
            )?;

            let span_chunks = validated.chunks.get(span.first_item..span.end_item).ok_or(
                BakError::InvalidContainer {
                    offset: 0,
                    detail: "coalesced chunk span out of bounds",
                },
            )?;
            for chunk in span_chunks {
                if cancel.is_some_and(CancellationToken::is_cancelled) {
                    return Err(BakError::Core(CoreError::Cancelled));
                }
                let chunk_off_u64 =
                    u64::try_from(chunk.payload_offset).map_err(|_| BakError::Overflow {
                        context: "mssqlbak_chunk_payload_offset",
                    })?;
                let rel_start_u64 =
                    chunk_off_u64
                        .checked_sub(span.offset)
                        .ok_or(BakError::Overflow {
                            context: "mssqlbak_coalesced_chunk_offset",
                        })?;
                let rel_start = usize::try_from(rel_start_u64).map_err(|_| BakError::Overflow {
                    context: "mssqlbak_coalesced_chunk_offset",
                })?;
                let rel_end =
                    rel_start
                        .checked_add(chunk.payload_len)
                        .ok_or(BakError::Overflow {
                            context: "mssqlbak_coalesced_chunk_end",
                        })?;
                let payload =
                    comp_scratch
                        .get(rel_start..rel_end)
                        .ok_or(BakError::UnexpectedEof {
                            context: "mssqlbak_chunk_payload",
                            offset: chunk.payload_offset,
                            needed: chunk.payload_len,
                        })?;

                decode_chunk_payload(chunk, payload, &mut decoders, uncomp_scratch, out)?;
            }

            idx = span.end_item;
        }

        Ok(())
    }

    /// Range-read and decompress a single `MSSQLBAK` v2 chunk `chunk_idx` directly into `out`,
    /// reusing caller-provided `ByteBudget`-accounted `comp_scratch` (used only for compressed
    /// chunks) and `out` buffers while observing `cancel`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn decompress_single_chunk_from_reader<R: BakReadAt + ?Sized>(
        &self,
        reader: &R,
        chunk_idx: usize,
        max_output_bytes: usize,
        xpress_decoder: &mut XpressHuffmanDecoder,
        zstd_decoder: &mut Option<ZstdChunkDecoder>,
        comp_scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
        cancel: Option<&CancellationToken>,
    ) -> BakResult<usize> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        let end_chunk = chunk_idx.checked_add(1).ok_or(BakError::Overflow {
            context: "single_chunk_end",
        })?;
        let validated = self.validate_chunk_range(
            chunk_idx,
            end_chunk,
            max_output_bytes,
            "decompress_single_chunk_from_reader called on uncompressed MTF container",
        )?;
        let chunk = validated.chunks.first().ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "single chunk index out of bounds",
        })?;
        let payload_off_u64 =
            u64::try_from(chunk.payload_offset).map_err(|_| BakError::Overflow {
                context: "mssqlbak_single_chunk_payload_offset",
            })?;

        match chunk.kind {
            ChunkKind::Uncompressed | ChunkKind::Sfmb => {
                out.resize(chunk.uncompressed_len, 0);
                read_range_checked(
                    reader,
                    payload_off_u64,
                    out.as_mut_slice(),
                    "mssqlbak_lob_raw_chunk_payload",
                )?;
            }
            ChunkKind::Compressed => {
                comp_scratch.resize(chunk.payload_len, 0);
                read_range_checked(
                    reader,
                    payload_off_u64,
                    comp_scratch.as_mut_slice(),
                    "mssqlbak_lob_comp_chunk_payload",
                )?;
                if cancel.is_some_and(CancellationToken::is_cancelled) {
                    return Err(BakError::Core(CoreError::Cancelled));
                }
                match validated.algorithm {
                    CompressionAlgorithm::Xpress => {
                        xpress_decoder.decompress_into(
                            comp_scratch.as_slice(),
                            chunk.uncompressed_len,
                            out,
                        )?;
                    }
                    CompressionAlgorithm::Zstd => {
                        let zstd = zstd_decoder.get_or_insert_with(ZstdChunkDecoder::new);
                        zstd.decompress_into(comp_scratch.as_slice(), chunk.uncompressed_len, out)?;
                    }
                }
            }
        }
        Ok(chunk.payload_len)
    }
}

/// Validated `MSSQLBAK` v2 chunk slice, total uncompressed byte count, and codec.
struct ValidatedChunkRange<'a> {
    chunks: &'a [CompressedChunkDesc],
    expected_total: usize,
    algorithm: CompressionAlgorithm,
}

/// Mutable codec state passed to [`decode_chunk_payload`].
struct ChunkDecoders<'a> {
    algorithm: CompressionAlgorithm,
    xpress: &'a mut XpressHuffmanDecoder,
    zstd: &'a mut Option<ZstdChunkDecoder>,
}

/// Decode one chunk's payload bytes into `out`, using `chunk_scratch` for compressed chunks.
fn decode_chunk_payload(
    chunk: &CompressedChunkDesc,
    payload: &[u8],
    decoders: &mut ChunkDecoders<'_>,
    chunk_scratch: &mut Vec<u8>,
    out: &mut Vec<u8>,
) -> BakResult<()> {
    match chunk.kind {
        ChunkKind::Compressed => {
            match decoders.algorithm {
                CompressionAlgorithm::Xpress => {
                    decoders.xpress.decompress_into(
                        payload,
                        chunk.uncompressed_len,
                        chunk_scratch,
                    )?;
                }
                CompressionAlgorithm::Zstd => {
                    if let Some(zstd) = decoders.zstd.as_mut() {
                        zstd.decompress_into(payload, chunk.uncompressed_len, chunk_scratch)?;
                    }
                }
            }
            out.extend_from_slice(chunk_scratch.as_slice());
        }
        ChunkKind::Uncompressed | ChunkKind::Sfmb => {
            out.extend_from_slice(payload);
        }
    }
    Ok(())
}

fn parse_seek_index_trailer_from_reader<R: BakReadAt + ?Sized>(
    reader: &R,
    off: u64,
    seek_index: &mut Vec<SeekIndexEntry>,
    read_scratch: &mut [u8; CONTAINER_HEADER_READ_BUF_BYTES],
    cancel: Option<&CancellationToken>,
) -> BakResult<u64> {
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
    let mut hdr = [0u8; 40];
    read_range_checked(reader, off, &mut hdr, "mssqlbak_seek_index_header")?;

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
    let entries_bytes_u64 = u64::try_from(entries_bytes).map_err(|_| BakError::Overflow {
        context: "seek_index_bytes_u64",
    })?;
    let entries_end = hdr_end
        .checked_add(entries_bytes_u64)
        .ok_or(BakError::Overflow {
            context: "seek_index_end",
        })?;
    if entries_end > reader.len() {
        return Err(BakError::UnexpectedEof {
            context: "mssqlbak_seek_index_entries",
            offset: usize::try_from(hdr_end).unwrap_or(usize::MAX),
            needed: entries_bytes,
        });
    }

    // Read seek-index entries in bounded 16-byte-aligned batches using `read_scratch`.
    let batch_cap = (read_scratch.len() / 16) * 16;
    let mut cursor = hdr_end;
    let mut remaining = entries_bytes;
    while remaining > 0 {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        let step = remaining.min(batch_cap);
        let buf = read_scratch.get_mut(..step).ok_or(BakError::Overflow {
            context: "seek_index_batch_slice",
        })?;
        read_range_checked(reader, cursor, buf, "mssqlbak_seek_index_entries")?;
        for pair in buf.as_chunks::<16>().0 {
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
        let step_u64 = u64::try_from(step).map_err(|_| BakError::Overflow {
            context: "seek_index_step_u64",
        })?;
        cursor = cursor.checked_add(step_u64).ok_or(BakError::Overflow {
            context: "seek_index_cursor",
        })?;
        remaining -= step;
    }

    Ok(entries_end)
}

/// Error context labels for compressed vs. uncompressed `MSSQLBAK` v2 data chunks.
struct ChunkErrorLabels {
    uncomp_len: &'static str,
    bomb: &'static str,
    payload_offset: &'static str,
    payload_len_u64: &'static str,
    payload_end: &'static str,
    payload_offset_usize: &'static str,
    eof: &'static str,
    uncomp_u64: &'static str,
    uncomp_off: &'static str,
}

impl ChunkErrorLabels {
    const COMPRESSED: Self = Self {
        uncomp_len: "chunk_uncomp_len",
        bomb: "mssqlbak_chunk_uncomp_len",
        payload_offset: "chunk_payload_offset",
        payload_len_u64: "chunk_comp_len_u64",
        payload_end: "chunk_payload_end",
        payload_offset_usize: "chunk_payload_offset_usize",
        eof: "mssqlbak_compressed_chunk",
        uncomp_u64: "chunk_uncomp_u64",
        uncomp_off: "chunk_uncomp_off",
    };

    const UNCOMPRESSED: Self = Self {
        uncomp_len: "raw_chunk_uncomp_len",
        bomb: "mssqlbak_raw_chunk_len",
        payload_offset: "raw_chunk_payload_offset",
        payload_len_u64: "raw_chunk_uncomp_u64",
        payload_end: "raw_chunk_payload_end",
        payload_offset_usize: "raw_chunk_payload_offset_usize",
        eof: "mssqlbak_uncompressed_chunk",
        uncomp_u64: "raw_chunk_uncomp_u64",
        uncomp_off: "raw_chunk_uncomp_off",
    };

    const fn for_kind(kind: ChunkKind) -> &'static Self {
        match kind {
            ChunkKind::Compressed => &Self::COMPRESSED,
            ChunkKind::Uncompressed | ChunkKind::Sfmb => &Self::UNCOMPRESSED,
        }
    }
}

/// Immutable framing bounds shared across `MSSQLBAK` v2 data-chunk descriptor validation.
struct V2ChunkParseContext {
    total_len: u64,
    max_chunk_output: usize,
    chunk_header_u64: u64,
}

impl V2ChunkParseContext {
    fn parse_data_chunk(
        &self,
        kind: ChunkKind,
        uncomp_sectors: usize,
        compressed_payload_len: Option<usize>,
        off: &mut u64,
        uncomp_off: &mut u64,
        chunks: &mut Vec<CompressedChunkDesc>,
    ) -> BakResult<()> {
        let labels = ChunkErrorLabels::for_kind(kind);
        let uncomp_len = uncomp_sectors
            .checked_mul(SECTOR_SIZE)
            .ok_or(BakError::Overflow {
                context: labels.uncomp_len,
            })?;
        if uncomp_len == 0 || uncomp_len > self.max_chunk_output {
            return Err(BakError::DecompressionBomb {
                context: labels.bomb,
                actual: uncomp_len,
                limit: self.max_chunk_output,
            });
        }
        let payload_len = compressed_payload_len.unwrap_or(uncomp_len);
        let payload_offset_u64 =
            off.checked_add(self.chunk_header_u64)
                .ok_or(BakError::Overflow {
                    context: labels.payload_offset,
                })?;
        let payload_len_u64 = u64::try_from(payload_len).map_err(|_| BakError::Overflow {
            context: labels.payload_len_u64,
        })?;
        let next_off =
            payload_offset_u64
                .checked_add(payload_len_u64)
                .ok_or(BakError::Overflow {
                    context: labels.payload_end,
                })?;
        let payload_offset =
            usize::try_from(payload_offset_u64).map_err(|_| BakError::Overflow {
                context: labels.payload_offset_usize,
            })?;
        if next_off > self.total_len {
            return Err(BakError::UnexpectedEof {
                context: labels.eof,
                offset: payload_offset,
                needed: payload_len,
            });
        }
        chunks.push(CompressedChunkDesc {
            index: chunks.len(),
            kind,
            payload_offset,
            payload_len,
            uncompressed_offset: *uncomp_off,
            uncompressed_len: uncomp_len,
        });
        let uncomp_u64 = u64::try_from(uncomp_len).map_err(|_| BakError::Overflow {
            context: labels.uncomp_u64,
        })?;
        *uncomp_off = uncomp_off
            .checked_add(uncomp_u64)
            .ok_or(BakError::Overflow {
                context: labels.uncomp_off,
            })?;
        *off = next_off;
        Ok(())
    }
}

fn align_up_strict_u64(offset: u64, align: u64) -> BakResult<u64> {
    let rem = offset % align;
    let delta = if rem == 0 { align } else { align - rem };
    offset.checked_add(delta).ok_or(BakError::Overflow {
        context: "align_up_strict",
    })
}

#[cfg(test)]
fn parse_seek_index_trailer(
    data: &[u8],
    off: usize,
    seek_index: &mut Vec<SeekIndexEntry>,
) -> BakResult<usize> {
    let mut scratch = [0u8; CONTAINER_HEADER_READ_BUF_BYTES];
    let end = parse_seek_index_trailer_from_reader(
        &SliceReader(data),
        u64::try_from(off).map_err(|_| BakError::Overflow {
            context: "seek_index_off_u64",
        })?,
        seek_index,
        &mut scratch,
        None,
    )?;
    usize::try_from(end).map_err(|_| BakError::Overflow {
        context: "seek_index_end_usize",
    })
}

#[cfg(test)]
fn align_up_strict(offset: usize, align: usize) -> BakResult<usize> {
    let aligned = align_up_strict_u64(
        u64::try_from(offset).map_err(|_| BakError::Overflow {
            context: "align_up_strict",
        })?,
        u64::try_from(align).map_err(|_| BakError::Overflow {
            context: "align_up_strict",
        })?,
    )?;
    usize::try_from(aligned).map_err(|_| BakError::Overflow {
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
    /// Validate that this container is `MSSQLBAK` v2, enforce `max_output_bytes`, and compute
    /// the total uncompressed output and chunk-scratch reservation sizes.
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
        let mut chunks_total = 0usize;
        let mut max_chunk_uncomp = 0usize;
        for chunk in &self.chunks {
            chunks_total =
                chunks_total
                    .checked_add(chunk.uncompressed_len)
                    .ok_or(BakError::Overflow {
                        context: "mssqlbak_budgeted_chunk_sum",
                    })?;
            if matches!(chunk.kind, ChunkKind::Uncompressed | ChunkKind::Sfmb)
                && chunk.payload_len != chunk.uncompressed_len
            {
                return Err(BakError::InvalidContainer {
                    offset: chunk.payload_offset,
                    detail: "uncompressed chunk payload length does not match uncompressed length",
                });
            }
            if chunk.kind == ChunkKind::Compressed && chunk.uncompressed_len > max_chunk_uncomp {
                max_chunk_uncomp = chunk.uncompressed_len;
            }
        }
        if chunks_total != total_uncompressed {
            return Err(BakError::InvalidContainer {
                offset: 0,
                detail: "chunk uncompressed length sum does not match container total",
            });
        }
        if total_uncompressed > max_output_bytes {
            return Err(BakError::DecompressionBomb {
                context: "mssqlbak_budgeted_total",
                actual: total_uncompressed,
                limit: max_output_bytes,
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
    decoders: &mut ChunkDecoders<'_>,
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
    decode_chunk_payload(chunk, payload, decoders, chunk_scratch, out)
}

/// Reusable budgeted decompression state for full-container `MSSQLBAK` v2 decoding.
struct V2DecompressionSession {
    algorithm: CompressionAlgorithm,
    xpress_decoder: XpressHuffmanDecoder,
    zstd_decoder: Option<ZstdChunkDecoder>,
    out: Vec<u8>,
    chunk_scratch: Vec<u8>,
    max_chunk_uncomp: usize,
}

impl V2DecompressionSession {
    fn new(plan: &V2DecompressionPlan) -> Self {
        let zstd_decoder =
            (plan.algorithm == CompressionAlgorithm::Zstd).then(ZstdChunkDecoder::new);
        Self {
            algorithm: plan.algorithm,
            xpress_decoder: XpressHuffmanDecoder::new(),
            zstd_decoder,
            out: Vec::with_capacity(plan.total_uncompressed),
            chunk_scratch: Vec::with_capacity(plan.max_chunk_uncomp),
            max_chunk_uncomp: plan.max_chunk_uncomp,
        }
    }

    fn decompress_chunk(
        &mut self,
        data: &[u8],
        chunk: &CompressedChunkDesc,
        cancel: &CancellationToken,
    ) -> BakResult<()> {
        if cancel.is_cancelled() {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        let mut decoders = ChunkDecoders {
            algorithm: self.algorithm,
            xpress: &mut self.xpress_decoder,
            zstd: &mut self.zstd_decoder,
        };
        decompress_v2_chunk(
            data,
            chunk,
            &mut decoders,
            &mut self.chunk_scratch,
            &mut self.out,
        )
    }

    fn finish(self, mut permit: BudgetPermit) -> BakResult<(Vec<u8>, BudgetPermit)> {
        let Self {
            out,
            chunk_scratch,
            max_chunk_uncomp,
            ..
        } = self;
        // Release the temporary chunk-scratch reservation now that `chunk_scratch` is no longer needed.
        drop(chunk_scratch);
        if max_chunk_uncomp > 0 {
            permit.release(max_chunk_uncomp)?;
        }
        Ok((out, permit))
    }
}

/// Decompress an already-parsed `MSSQLBAK` v2 container using a pre-acquired [`BudgetPermit`]
/// covering at least `plan.total_with_scratch` bytes while cooperatively observing `cancel`.
///
/// Releases `plan.max_chunk_uncomp` bytes from `permit` as soon as the temporary chunk scratch
/// buffer is dropped. Intended to run on a blocking thread pool when invoked from async code.
pub(crate) fn decompress_mssqlbak_v2_with_permit(
    container: &BakContainer,
    plan: &V2DecompressionPlan,
    data: &[u8],
    permit: BudgetPermit,
    cancel: &CancellationToken,
) -> BakResult<(Vec<u8>, BudgetPermit)> {
    if cancel.is_cancelled() {
        return Err(BakError::Core(CoreError::Cancelled));
    }

    let mut session = V2DecompressionSession::new(plan);
    for chunk in &container.chunks {
        session.decompress_chunk(data, chunk, cancel)?;
    }

    session.finish(permit)
}

/// Decompress an already-parsed `MSSQLBAK` v2 container backed by `Arc<[u8]>` into a
/// `ByteBudget`-accounted buffer on Tokio's blocking thread pool while cooperatively observing
/// `cancel`.
///
/// Moves the acquired [`BudgetPermit`] into the blocking closure so permit lifetime stays bound to
/// the decompression buffers even if the awaiting future is dropped or aborted.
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

    let cancel_blocking = cancel.clone();
    tokio::task::spawn_blocking(
        move || -> BakResult<(BakContainer, Vec<u8>, BudgetPermit)> {
            let (out, permit) = decompress_mssqlbak_v2_with_permit(
                &container,
                &plan,
                &data,
                permit,
                &cancel_blocking,
            )?;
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
    let permit = budget
        .acquire_cancellable(plan.total_with_scratch, cancel)
        .await?;

    let mut session = V2DecompressionSession::new(&plan);
    for chunk in &container.chunks {
        session.decompress_chunk(data, chunk, cancel)?;
        tokio::task::yield_now().await;
    }

    session.finish(permit)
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

    fn spawn_heartbeat() -> (
        Arc<std::sync::atomic::AtomicBool>,
        Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let done = Arc::new(AtomicBool::new(false));
        let ticks = Arc::new(AtomicUsize::new(0));
        let done_hb = Arc::clone(&done);
        let ticks_hb = Arc::clone(&ticks);
        let handle = tokio::spawn(async move {
            while !done_hb.load(Ordering::Relaxed) {
                ticks_hb.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
            }
        });
        (done, ticks, handle)
    }

    #[tokio::test(flavor = "current_thread")]
    async fn parsed_and_slice_v2_decompress_allow_concurrent_heartbeat_and_cancel_cleanly() {
        use std::sync::atomic::Ordering;

        let fixtures = [
            build_multi_chunk_xpress_bak(32, 16), // 32 * 8 KiB = 256 KiB XPRESS
            build_multi_chunk_zstd_bak(32, 16),   // 32 * 8 KiB = 256 KiB ZSTD
        ];

        for (bak, expected) in fixtures {
            let budget = ByteBudget::new(8 * 1024 * 1024).expect("budget");
            let cancel = CancellationToken::new();

            // 1. Offloaded `decompress_parsed_mssqlbak_v2_budgeted` lets a concurrent heartbeat
            //    task run on the single-threaded runtime while the blocking pool decompresses.
            let (done, ticks, hb) = spawn_heartbeat();

            let container = BakContainer::parse(&bak).expect("parse container");
            let raw: Arc<[u8]> = Arc::from(bak.as_slice());
            let mut decomp = std::pin::pin!(decompress_parsed_mssqlbak_v2_budgeted(
                raw,
                container,
                8 * 1024 * 1024,
                &budget,
                &cancel,
            ));
            // Confirm first poll yields Pending, then yield so hb runs even if blocking work finishes fast.
            let first = std::future::poll_fn(|cx| {
                std::task::Poll::Ready(std::future::Future::poll(decomp.as_mut(), cx))
            })
            .await;
            assert!(
                first.is_pending(),
                "offloaded decompress must yield Pending"
            );
            tokio::task::yield_now().await;
            let (returned_container, decoded, permit) =
                decomp.await.expect("parsed budgeted decompress");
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
            let (done_slice, ticks_slice, hb2) = spawn_heartbeat();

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
    async fn decompress_parsed_rejects_mismatched_chunk_sum() {
        let (bak, _) = build_multi_chunk_xpress_bak(4, 16);
        let mut forged = BakContainer::parse(&bak).expect("parse container");
        // Under-report `total_uncompressed_bytes` relative to the actual chunk sum.
        forged.total_uncompressed_bytes = 512;

        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let cancel = CancellationToken::new();
        let err = decompress_parsed_mssqlbak_v2_budgeted(
            Arc::from(bak.as_slice()),
            forged,
            1024 * 1024,
            &budget,
            &cancel,
        )
        .await;
        assert!(matches!(err, Err(BakError::InvalidContainer { .. })));
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn parse_from_reader_skips_chunk_payloads_and_reads_only_headers_sfmb_and_trailers() {
        use std::sync::Mutex;

        #[derive(Debug)]
        struct RecordingReader {
            data: Vec<u8>,
            ranges: Mutex<Vec<(u64, usize)>>,
        }

        impl BakReadAt for RecordingReader {
            fn len(&self) -> u64 {
                u64::try_from(self.data.len()).unwrap_or(u64::MAX)
            }

            fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
                let start = usize::try_from(offset)
                    .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "offset"))?;
                let end = start.checked_add(buf.len()).ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, "overflow")
                })?;
                let slice = self
                    .data
                    .get(start..end)
                    .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "eof"))?;
                buf.copy_from_slice(slice);
                self.ranges.lock().expect("lock").push((offset, buf.len()));
                Ok(())
            }
        }

        // Build an MSSQLBAK v2 container with 4 compressed XPRESS chunks, a 0x2c seek-index
        // trailer with 4 entries, and a trailing 4 KiB SFMB block.
        let (mut buf, _) = build_multi_chunk_xpress_bak(4, 16);
        // Replace the 0x24 segment-end marker with a 0x2c trailer containing 4 entries.
        let base_parsed = BakContainer::parse(&buf).expect("parse base");
        let last_chunk = base_parsed.chunks.last().expect("last chunk");
        let seg_end_off = last_chunk.payload_offset + last_chunk.payload_len;
        buf.truncate(seg_end_off);

        let mut trailer = vec![0u8; 40 + 4 * 16];
        trailer[0] = FLAG_SEGMENT_END_WITH_INDEX;
        trailer[28..32].copy_from_slice(&4u32.to_le_bytes());
        for (i, chunk) in base_parsed.chunks.iter().enumerate().take(4) {
            let entry_off = 40 + i * 16;
            let uncomp_off = u64::try_from(i * 8192).expect("u64");
            let comp_off = u64::try_from(chunk.payload_offset).expect("u64");
            trailer[entry_off..entry_off + 8].copy_from_slice(&uncomp_off.to_le_bytes());
            trailer[entry_off + 8..entry_off + 16].copy_from_slice(&comp_off.to_le_bytes());
        }
        buf.extend_from_slice(&trailer);
        let aligned = align_up_strict(buf.len() - 1, TAPE_BLOCK_ALIGN).expect("align");
        buf.resize(aligned, 0);

        let mut sfmb = vec![0u8; 4096];
        sfmb[0..4].copy_from_slice(b"SFMB");
        buf.extend_from_slice(&sfmb);

        let expected = BakContainer::parse(&buf).expect("slice parse");
        let reader = RecordingReader {
            data: buf.clone(),
            ranges: Mutex::new(Vec::new()),
        };
        let streamed = BakContainer::parse_from_reader(&reader, None).expect("reader parse");

        assert_eq!(streamed.format, expected.format);
        assert_eq!(streamed.chunks, expected.chunks);
        assert_eq!(streamed.seek_index, expected.seek_index);
        assert_eq!(
            streamed.total_uncompressed_bytes,
            expected.total_uncompressed_bytes
        );

        let recorded = reader.ranges.lock().expect("lock").clone();
        let total_bytes_read: usize = recorded.iter().map(|(_, len)| *len).sum();
        let compressed_payload_bytes: usize = streamed
            .chunks
            .iter()
            .filter(|c| c.kind == ChunkKind::Compressed)
            .map(|c| c.payload_len)
            .sum();
        assert!(compressed_payload_bytes > 0);
        assert!(
            total_bytes_read < buf.len().saturating_sub(compressed_payload_bytes),
            "parse_from_reader read {total_bytes_read} bytes, expected far less than {} (payloads = {compressed_payload_bytes})",
            buf.len()
        );

        // Assert zero reads intersect any compressed chunk payload byte range.
        for chunk in streamed
            .chunks
            .iter()
            .filter(|c| c.kind == ChunkKind::Compressed)
        {
            let p_start = u64::try_from(chunk.payload_offset).expect("u64");
            let p_end = p_start + u64::try_from(chunk.payload_len).expect("u64");
            for &(r_off, r_len) in &recorded {
                let r_end = r_off + u64::try_from(r_len).expect("u64");
                assert!(
                    r_end <= p_start || r_off >= p_end,
                    "read [{r_off}..{r_end}) overlapped compressed payload [{p_start}..{p_end})"
                );
            }
        }
    }

    #[test]
    fn parse_from_reader_observes_cancellation_mid_index() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Debug)]
        struct CancellingReader {
            data: Vec<u8>,
            cancel: CancellationToken,
            reads: AtomicUsize,
            cancel_on_read: usize,
        }

        impl BakReadAt for CancellingReader {
            fn len(&self) -> u64 {
                u64::try_from(self.data.len()).unwrap_or(u64::MAX)
            }

            fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
                let n = self.reads.fetch_add(1, Ordering::SeqCst) + 1;
                if n == self.cancel_on_read {
                    self.cancel.cancel();
                }
                let start = usize::try_from(offset)
                    .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "offset"))?;
                let end = start.checked_add(buf.len()).ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, "overflow")
                })?;
                let slice = self
                    .data
                    .get(start..end)
                    .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "eof"))?;
                buf.copy_from_slice(slice);
                Ok(())
            }
        }

        let (bak, _) = build_multi_chunk_xpress_bak(16, 16);
        let cancel = CancellationToken::new();
        let reader = CancellingReader {
            data: bak,
            cancel: cancel.clone(),
            reads: AtomicUsize::new(0),
            cancel_on_read: 3,
        };

        let err = BakContainer::parse_from_reader(&reader, Some(&cancel));
        assert!(
            matches!(err, Err(BakError::Core(CoreError::Cancelled))),
            "expected Cancelled, got {err:?}"
        );
        assert!(
            reader.reads.load(Ordering::SeqCst) < 16,
            "parser should stop promptly after cancellation"
        );
    }

    #[test]
    fn decompress_chunk_range_from_reader_coalesces_spans_with_identical_output() {
        use std::sync::Mutex;

        #[derive(Debug)]
        struct RecordingReader {
            data: Vec<u8>,
            ranges: Mutex<Vec<(u64, usize)>>,
        }

        impl BakReadAt for RecordingReader {
            fn len(&self) -> u64 {
                u64::try_from(self.data.len()).unwrap_or(u64::MAX)
            }

            fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
                self.ranges.lock().expect("lock").push((offset, buf.len()));
                let start = usize::try_from(offset)
                    .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "offset"))?;
                let end = start.checked_add(buf.len()).ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, "overflow")
                })?;
                let slice = self
                    .data
                    .get(start..end)
                    .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "eof"))?;
                buf.copy_from_slice(slice);
                Ok(())
            }
        }

        let (bak, expected_plain) = build_multi_chunk_xpress_bak(12, 16);
        let container = BakContainer::parse(&bak).expect("parse container");
        assert!(container.chunks.len() >= 12);

        let reader = RecordingReader {
            data: bak.clone(),
            ranges: Mutex::new(Vec::new()),
        };
        let mut xpress = XpressHuffmanDecoder::new();
        let mut zstd = None;
        let mut comp_scratch = Vec::new();
        let mut uncomp_scratch = Vec::new();
        let mut out = Vec::new();

        let max_out = usize::try_from(container.total_uncompressed_bytes).expect("usize");
        container
            .decompress_chunk_range_from_reader(
                &reader,
                0,
                container.chunks.len(),
                max_out,
                &mut xpress,
                &mut zstd,
                &mut comp_scratch,
                &mut uncomp_scratch,
                &mut out,
                None,
            )
            .expect("coalesced decompress");

        assert_eq!(out, expected_plain);
        let recorded = reader.ranges.lock().expect("lock").clone();
        assert!(
            recorded.len() < container.chunks.len(),
            "expected coalesced reads ({}) < chunk count ({})",
            recorded.len(),
            container.chunks.len()
        );
        assert!(
            recorded
                .iter()
                .all(|&(_, len)| len <= DEFAULT_COALESCED_CHUNK_SPAN_BYTES),
            "every coalesced read must respect DEFAULT_COALESCED_CHUNK_SPAN_BYTES: {recorded:?}"
        );
    }

    #[test]
    fn decompress_chunk_range_from_reader_observes_cancellation_mid_span_loop() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Debug)]
        struct CancellingReader {
            data: Vec<u8>,
            cancel: CancellationToken,
            reads: AtomicUsize,
            cancel_on_read: usize,
        }

        impl BakReadAt for CancellingReader {
            fn len(&self) -> u64 {
                u64::try_from(self.data.len()).unwrap_or(u64::MAX)
            }

            fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
                let n = self.reads.fetch_add(1, Ordering::SeqCst) + 1;
                if n == self.cancel_on_read {
                    self.cancel.cancel();
                }
                let start = usize::try_from(offset)
                    .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "offset"))?;
                let end = start.checked_add(buf.len()).ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::InvalidInput, "overflow")
                })?;
                let slice = self
                    .data
                    .get(start..end)
                    .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "eof"))?;
                buf.copy_from_slice(slice);
                Ok(())
            }
        }

        let (bak, _) = build_multi_chunk_xpress_bak(12, 16);
        let container = BakContainer::parse(&bak).expect("parse container");
        let cancel = CancellationToken::new();
        let reader = CancellingReader {
            data: bak,
            cancel: cancel.clone(),
            reads: AtomicUsize::new(0),
            cancel_on_read: 1,
        };
        let mut xpress = XpressHuffmanDecoder::new();
        let mut zstd = None;
        let mut comp_scratch = Vec::with_capacity(128);
        let mut uncomp_scratch = Vec::new();
        let mut out = Vec::new();

        let max_out = usize::try_from(container.total_uncompressed_bytes).expect("usize");
        let err = container.decompress_chunk_range_from_reader_with_cap(
            &reader,
            0,
            container.chunks.len(),
            max_out,
            128,
            &mut xpress,
            &mut zstd,
            &mut comp_scratch,
            &mut uncomp_scratch,
            &mut out,
            Some(&cancel),
        );
        assert!(
            matches!(err, Err(BakError::Core(CoreError::Cancelled))),
            "expected Cancelled, got {err:?}"
        );
        assert_eq!(
            reader.reads.load(Ordering::SeqCst),
            1,
            "must stop immediately after first span triggers cancellation"
        );
    }

    fn synthetic_v2_xpress_header() -> Vec<u8> {
        let mut buf = vec![0u8; MSSQLBAK_HEADER_SIZE];
        buf[0..8].copy_from_slice(b"MSSQLBAK");
        buf[8..12].copy_from_slice(&2u32.to_le_bytes());
        buf[12..16].copy_from_slice(&3u32.to_le_bytes());
        buf
    }

    #[test]
    fn rejects_zero_sector_compressed_and_uncompressed_chunks() {
        for (flag, expected_context) in [
            (FLAG_COMPRESSED_CHUNK, "mssqlbak_chunk_uncomp_len"),
            (FLAG_UNCOMPRESSED_CHUNK, "mssqlbak_raw_chunk_len"),
        ] {
            let mut buf = synthetic_v2_xpress_header();
            let w0: u32 = u32::from(flag) | (16u32 << 16);
            buf.extend_from_slice(&w0.to_le_bytes());
            buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);

            let err = BakContainer::parse(&buf).expect_err("zero-sector chunk must fail");
            assert!(
                matches!(
                    err,
                    BakError::DecompressionBomb {
                        context,
                        actual: 0,
                        limit: MAX_XPRESS_CHUNK_OUTPUT,
                    } if context == expected_context
                ),
                "unexpected error for flag 0x{flag:02x}: {err:?}"
            );
        }
    }

    #[test]
    fn rejects_over_limit_max_chunk_output_for_both_chunk_kinds() {
        let ctx = V2ChunkParseContext {
            total_len: 16 * 1024,
            max_chunk_output: 512,
            chunk_header_u64: u64::try_from(CHUNK_HEADER_SIZE).expect("u64"),
        };

        for (kind, comp_len, expected_context) in [
            (ChunkKind::Compressed, Some(64), "mssqlbak_chunk_uncomp_len"),
            (ChunkKind::Uncompressed, None, "mssqlbak_raw_chunk_len"),
        ] {
            let mut off = u64::try_from(MSSQLBAK_HEADER_SIZE).expect("u64");
            let mut uncomp_off = 0u64;
            let mut chunks = Vec::new();

            let err = ctx
                .parse_data_chunk(kind, 2, comp_len, &mut off, &mut uncomp_off, &mut chunks)
                .expect_err("over-limit chunk must fail");
            assert!(
                matches!(
                    err,
                    BakError::DecompressionBomb {
                        context,
                        actual: 1024,
                        limit: 512,
                    } if context == expected_context
                ),
                "unexpected error for {kind:?}: {err:?}"
            );
            assert_eq!(chunks.len(), 0);
            assert_eq!(uncomp_off, 0);
        }
    }

    #[test]
    fn rejects_truncated_payloads_for_compressed_and_uncompressed_chunks() {
        // Compressed chunk declares comp_len = 128 bytes, but only 64 payload bytes are present.
        let mut comp_buf = synthetic_v2_xpress_header();
        let comp_w0: u32 = u32::from(FLAG_COMPRESSED_CHUNK) | (1u32 << 8) | (128u32 << 16);
        comp_buf.extend_from_slice(&comp_w0.to_le_bytes());
        comp_buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        comp_buf.extend_from_slice(&[0u8; 64]);

        let comp_err = BakContainer::parse(&comp_buf).expect_err("truncated compressed chunk");
        assert!(
            matches!(
                comp_err,
                BakError::UnexpectedEof {
                    context: "mssqlbak_compressed_chunk",
                    offset,
                    needed: 128,
                } if offset == MSSQLBAK_HEADER_SIZE + CHUNK_HEADER_SIZE
            ),
            "unexpected compressed truncation error: {comp_err:?}"
        );

        // Uncompressed chunk declares 1 sector (512 bytes) and a small non-zero comp_len (16)
        // in the control word; comp_len must be ignored and EOF checked against uncomp_len (512).
        let mut raw_buf = synthetic_v2_xpress_header();
        let raw_w0: u32 = u32::from(FLAG_UNCOMPRESSED_CHUNK) | (1u32 << 8) | (16u32 << 16);
        raw_buf.extend_from_slice(&raw_w0.to_le_bytes());
        raw_buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        raw_buf.extend_from_slice(&[0u8; 256]);

        let raw_err = BakContainer::parse(&raw_buf).expect_err("truncated uncompressed chunk");
        assert!(
            matches!(
                raw_err,
                BakError::UnexpectedEof {
                    context: "mssqlbak_uncompressed_chunk",
                    offset,
                    needed: 512,
                } if offset == MSSQLBAK_HEADER_SIZE + CHUNK_HEADER_SIZE
            ),
            "unexpected uncompressed truncation error: {raw_err:?}"
        );
    }
}
