//! Clean-room SQL Server `.bak` container framing (`TAPE` uncompressed MTF and `MSSQLBAK` v2
//! XPRESS-compressed streams).
//!
//! Format details are documented in `docs/formats/mssql-bak-container.md`.

use tokio_util::sync::CancellationToken;
use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

use crate::error::{BakError, BakResult};
use crate::le::read_u32_le;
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

/// Bounded sliding-window buffer size used by [`BakContainer::parse_from_reader`] for
/// `MSSQLBAK` v2 chunk headers, `SFMB` markers, `0x2c` seek-index trailers, and trailing
/// zero-padding validation (256 KiB, matching [`DEFAULT_COALESCED_CHUNK_SPAN_BYTES`]).
pub const CONTAINER_HEADER_READ_BUF_BYTES: usize = DEFAULT_COALESCED_CHUNK_SPAN_BYTES;

/// Exact sliding-window buffer byte length allocated by [`BakContainer::parse_from_reader`] for
/// an input of `total_len` bytes (`min(total_len, CONTAINER_HEADER_READ_BUF_BYTES)`).
#[must_use]
pub(crate) fn container_header_window_bytes(total_len: u64) -> usize {
    usize::try_from(total_len).map_or(CONTAINER_HEADER_READ_BUF_BYTES, |len| {
        len.min(CONTAINER_HEADER_READ_BUF_BYTES)
    })
}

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
///
/// Covers about 1 TiB of uncompressed data at 64 KiB per chunk. Memory is limited separately:
/// metadata scans charge every descriptor to the [`ByteBudget`].
const MAX_CHUNKS: usize = 16_777_216;

/// Initial number of chunk descriptors reserved on first growth under a [`ByteBudget`].
const INITIAL_CHUNK_RESERVE: usize = 4;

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

    let hdr_err = || BakError::UnexpectedEof {
        context: "container_magic",
        offset: 0,
        needed: 16,
    };
    let hdr = data.get(0..16).ok_or_else(hdr_err)?;

    if hdr.get(0..8) != Some(MSSQLBAK_MAGIC.as_slice()) {
        return Err(BakError::InvalidContainer {
            offset: 0,
            detail: "unrecognized backup header magic (expected TAPE or MSSQLBAK)",
        });
    }

    let version = read_u32_le(hdr, 8).ok_or_else(hdr_err)?;
    if version != MSSQLBAK_VERSION_2 {
        return Err(BakError::UnsupportedFeature {
            detail: "only MSSQLBAK version 2 is supported in P0",
        });
    }

    let alg_id = read_u32_le(hdr, 12).ok_or_else(hdr_err)?;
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

/// [`ByteBudget`] reservation for a growing chunk index.
struct ChunkIndexBudget<'a> {
    budget: &'a ByteBudget,
    cancel: &'a CancellationToken,
    rt_handle: &'a tokio::runtime::Handle,
    permit: Option<BudgetPermit>,
}

impl ChunkIndexBudget<'_> {
    /// Ensure `chunks` can grow by one entry, reserving budget before allocating.
    ///
    /// Grows geometrically (doubling capacity up to `MAX_CHUNKS`), capping growth steps to
    /// available [`ByteBudget`] bytes via halving fallback before single-entry fallback.
    /// Only the first reservation waits for other budget users. Waiting while already holding part
    /// of the index could deadlock two scans, so later ones fail fast like other index growth does.
    fn reserve_one(&mut self, chunks: &mut Vec<CompressedChunkDesc>) -> BakResult<()> {
        if chunks.len() < chunks.capacity() {
            return Ok(());
        }
        let remaining = MAX_CHUNKS.saturating_sub(chunks.capacity());
        if remaining == 0 {
            return Err(BakError::DecompressionBomb {
                context: "mssqlbak_chunk_count",
                actual: chunks.len(),
                limit: MAX_CHUNKS,
            });
        }
        let elem_size = std::mem::size_of::<CompressedChunkDesc>();
        let held = self.permit.as_ref().map_or(0, BudgetPermit::bytes);
        let cap_entries = self.budget.capacity() / elem_size;
        let desired = chunks
            .capacity()
            .max(INITIAL_CHUNK_RESERVE)
            .min(remaining)
            .min(cap_entries.max(1));
        let avail_entries = self.budget.available() / elem_size;

        let try_acquire_step = |step: usize| -> BakResult<Option<BudgetPermit>> {
            let bytes = step.checked_mul(elem_size).ok_or(BakError::Overflow {
                context: "chunk_index_budget_mul",
            })?;
            match self.budget.try_acquire(bytes) {
                Ok(Some(extra)) => Ok(Some(extra)),
                Ok(None) | Err(CoreError::BudgetExceeded { .. }) => Ok(None),
                Err(err) => Err(BakError::Core(err)),
            }
        };

        let mut step = desired;
        while step > 1 && step > avail_entries {
            step /= 2;
        }
        let mut acquired = None;
        if avail_entries > 0 || held > 0 {
            while step > 0 {
                if let Some(extra) = try_acquire_step(step)? {
                    acquired = Some((step, extra));
                    break;
                }
                step /= 2;
            }
        }

        let (actual_add, extra) = match acquired {
            Some(pair) => pair,
            None if held == 0 => {
                let wait_bytes = desired.checked_mul(elem_size).ok_or(BakError::Overflow {
                    context: "chunk_index_budget_mul",
                })?;
                let extra = self
                    .rt_handle
                    .block_on(self.budget.acquire_cancellable(wait_bytes, self.cancel))
                    .map_err(BakError::Core)?;
                (desired, extra)
            }
            None => {
                return Err(BakError::Core(CoreError::BudgetExceeded {
                    requested: held.saturating_add(elem_size),
                    capacity: self.budget.capacity(),
                }));
            }
        };

        match self.permit.as_mut() {
            Some(active) => active.merge(extra).map_err(BakError::Core)?,
            None => self.permit = Some(extra),
        }
        chunks.reserve_exact(actual_add);
        Ok(())
    }

    /// Release any permit bytes beyond `capacity` after post-parse shrinking.
    fn trim_to_capacity(&mut self, capacity: usize) -> BakResult<()> {
        let needed_bytes = capacity
            .checked_mul(std::mem::size_of::<CompressedChunkDesc>())
            .ok_or(BakError::Overflow {
                context: "chunk_index_trim_mul",
            })?;
        if needed_bytes == 0 {
            self.permit = None;
            return Ok(());
        }
        if let Some(active) = self.permit.as_mut() {
            let excess = active.bytes().saturating_sub(needed_bytes);
            if excess > 0 {
                active.release(excess).map_err(BakError::Core)?;
            }
        }
        Ok(())
    }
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
    /// using a bounded [`CONTAINER_HEADER_READ_BUF_BYTES`] sliding read window.
    ///
    /// Serves `MSSQLBAK` v2 chunk control words, `SFMB` markers, `0x2c` seek-index trailers, and
    /// trailing zero-padding checks from the reusable sliding window rather than issuing per-chunk
    /// 4-byte reads. Cooperatively observes `cancel` on every chunk, window refill, and seek-index
    /// batch.
    ///
    /// # Errors
    /// Returns [`BakError`] if reading fails, `cancel` is triggered, or the container header,
    /// chunk framing, or bomb caps are violated.
    pub fn parse_from_reader<R: BakReadAt + ?Sized>(
        reader: &R,
        cancel: Option<&CancellationToken>,
    ) -> BakResult<Self> {
        Self::parse_from_reader_inner(reader, cancel, None)
    }

    /// Like [`Self::parse_from_reader`], but charges the chunk index to `budget` as it grows.
    ///
    /// The returned permit covers [`Self::chunks`] and is `None` if no chunk was indexed. Must run
    /// on a blocking thread, because it may wait on `rt_handle` for `budget` to become available.
    ///
    /// # Errors
    /// Also returns [`CoreError::BudgetExceeded`] if the chunk index does not fit in `budget`.
    pub fn parse_from_reader_budgeted<R: BakReadAt + ?Sized>(
        reader: &R,
        cancel: &CancellationToken,
        budget: &ByteBudget,
        rt_handle: &tokio::runtime::Handle,
    ) -> BakResult<(Self, Option<BudgetPermit>)> {
        let mut chunk_budget = ChunkIndexBudget {
            budget,
            cancel,
            rt_handle,
            permit: None,
        };
        let container =
            Self::parse_from_reader_inner(reader, Some(cancel), Some(&mut chunk_budget))?;
        Ok((container, chunk_budget.permit))
    }

    fn parse_from_reader_inner<R: BakReadAt + ?Sized>(
        reader: &R,
        cancel: Option<&CancellationToken>,
        chunk_budget: Option<&mut ChunkIndexBudget<'_>>,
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
                Self::parse_mssqlbak_v2_from_reader(reader, format, cancel, chunk_budget)
            }
        }
    }

    fn parse_mssqlbak_v2_from_reader<R: BakReadAt + ?Sized>(
        reader: &R,
        format: ContainerFormat,
        cancel: Option<&CancellationToken>,
        chunk_budget: Option<&mut ChunkIndexBudget<'_>>,
    ) -> BakResult<Self> {
        Self::parse_mssqlbak_v2_from_reader_with_window(
            reader,
            format,
            CONTAINER_HEADER_READ_BUF_BYTES,
            cancel,
            chunk_budget,
        )
    }

    #[expect(clippy::too_many_lines)]
    fn parse_mssqlbak_v2_from_reader_with_window<R: BakReadAt + ?Sized>(
        reader: &R,
        format: ContainerFormat,
        window_bytes: usize,
        cancel: Option<&CancellationToken>,
        mut chunk_budget: Option<&mut ChunkIndexBudget<'_>>,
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
        let mut window = SlidingWindowReader::new(reader, window_bytes, cancel);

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
            // Each iteration appends at most one descriptor.
            if let Some(budget) = chunk_budget.as_deref_mut() {
                budget.reserve_one(&mut chunks)?;
            }

            let off_usize = usize::try_from(off).map_err(|_| BakError::Overflow {
                context: "mssqlbak_offset_usize",
            })?;

            // Read 4-byte marker / chunk control word from the sliding window.
            let mut w0_bytes = [0u8; 4];
            window.read_exact(off, &mut w0_bytes, "mssqlbak_chunk_control")?;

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
                        &mut window,
                        off,
                        &mut seek_index,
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
                    let mut cursor = off;
                    while cursor < next {
                        let remaining =
                            usize::try_from(next.saturating_sub(cursor)).map_err(|_| {
                                BakError::Overflow {
                                    context: "zero_pad_len",
                                }
                            })?;
                        let step = remaining.min(window.capacity());
                        if step == 0 {
                            let mut byte = [0u8; 1];
                            window.read_exact(cursor, &mut byte, "mssqlbak_zero_padding")?;
                            if byte[0] != 0 {
                                return Err(BakError::InvalidContainer {
                                    offset: off_usize,
                                    detail: "unexpected zero chunk control byte followed by non-zero data",
                                });
                            }
                            cursor = cursor.checked_add(1).ok_or(BakError::Overflow {
                                context: "zero_pad_cursor",
                            })?;
                        } else {
                            let pad_slice =
                                window.read_slice(cursor, step, "mssqlbak_zero_padding")?;
                            if !pad_slice.iter().all(|&b| b == 0) {
                                return Err(BakError::InvalidContainer {
                                    offset: off_usize,
                                    detail: "unexpected zero chunk control byte followed by non-zero data",
                                });
                            }
                            let step_u64 = u64::try_from(step).map_err(|_| BakError::Overflow {
                                context: "zero_pad_step_u64",
                            })?;
                            cursor = cursor.checked_add(step_u64).ok_or(BakError::Overflow {
                                context: "zero_pad_cursor",
                            })?;
                        }
                    }
                    off = next;
                }
                _ => {
                    return Err(BakError::InvalidContainer {
                        offset: off_usize,
                        detail: "unrecognized MSSQLBAK v2 chunk control flag",
                    });
                }
            }
        }

        if chunks.capacity() > chunks.len() {
            chunks.shrink_to_fit();
        }
        if let Some(budget) = chunk_budget {
            budget.trim_to_capacity(chunks.capacity())?;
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

    /// Range-read and decompress a contiguous slice of chunks `[start_chunk..end_chunk)` from
    /// `reader` into `out`, reusing a caller-provided `ByteBudget`-accounted `comp_scratch`
    /// buffer.
    ///
    /// Decodes every chunk directly into `out` without an intermediate uncompressed staging
    /// buffer. Coalesces adjacent chunks separated by at most [`MAX_CHUNK_COALESCE_GAP_BYTES`]
    /// (28-byte chunk headers) into bounded range reads capped at `max_span_bytes` (for example,
    /// [`DEFAULT_COALESCED_CHUNK_SPAN_BYTES`]), then slices each chunk payload from
    /// `comp_scratch` for decoding.
    ///
    /// # Errors
    /// Returns [`BakError`] if the range is invalid, reading fails, cancellation triggers, any
    /// chunk fails decompression, or `max_output_bytes` is exceeded.
    #[expect(clippy::too_many_arguments)]
    pub fn decompress_chunk_range_from_reader_with_cap<R: BakReadAt + ?Sized>(
        &self,
        reader: &R,
        start_chunk: usize,
        end_chunk: usize,
        max_output_bytes: usize,
        max_span_bytes: usize,
        xpress_decoder: &mut XpressHuffmanDecoder,
        zstd_decoder: &mut Option<ZstdChunkDecoder>,
        comp_scratch: &mut Vec<u8>,
        out: &mut Vec<u8>,
        cancel: Option<&CancellationToken>,
    ) -> BakResult<()> {
        let validated = self.validate_chunk_range(
            start_chunk,
            end_chunk,
            max_output_bytes,
            "decompress_chunk_range_from_reader_with_cap called on uncompressed MTF container",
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

                decode_chunk_payload(chunk, payload, &mut decoders, out)?;
            }

            idx = span.end_item;
        }

        Ok(())
    }

    /// Range-read and decompress a single `MSSQLBAK` v2 chunk `chunk_idx` directly into `out`,
    /// reusing caller-provided `ByteBudget`-accounted `comp_scratch` (used only for compressed
    /// chunks) and `out` buffers while observing `cancel`.
    #[expect(clippy::too_many_arguments)]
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

/// Decode one chunk's payload bytes directly into `out`.
fn decode_chunk_payload(
    chunk: &CompressedChunkDesc,
    payload: &[u8],
    decoders: &mut ChunkDecoders<'_>,
    out: &mut Vec<u8>,
) -> BakResult<()> {
    match chunk.kind {
        ChunkKind::Compressed => match decoders.algorithm {
            CompressionAlgorithm::Xpress => {
                decoders
                    .xpress
                    .decompress_append_into(payload, chunk.uncompressed_len, out)?;
            }
            CompressionAlgorithm::Zstd => {
                if let Some(zstd) = decoders.zstd.as_mut() {
                    zstd.decompress_append_into(payload, chunk.uncompressed_len, out)?;
                }
            }
        },
        ChunkKind::Uncompressed | ChunkKind::Sfmb => {
            out.extend_from_slice(payload);
        }
    }
    Ok(())
}

/// Bounded sliding-window reader over a [`BakReadAt`] backend for Phase 1 `MSSQLBAK` v2
/// container indexing.
///
/// Allocates one reusable heap buffer of size `min(reader.len(), max_window_bytes)` (accounted
/// for under `ByteBudget` via [`CONTAINER_HEADER_READ_BUF_BYTES`]) and refills it sequentially
/// when requested byte ranges fall outside or straddle the cached window.
struct SlidingWindowReader<'a, R: BakReadAt + ?Sized> {
    reader: &'a R,
    total_len: u64,
    window_start: u64,
    window_len: usize,
    buf: Vec<u8>,
    cancel: Option<&'a CancellationToken>,
}

impl<'a, R: BakReadAt + ?Sized> SlidingWindowReader<'a, R> {
    fn new(reader: &'a R, max_window_bytes: usize, cancel: Option<&'a CancellationToken>) -> Self {
        let total_len = reader.len();
        let cap =
            usize::try_from(total_len).map_or(max_window_bytes, |len| len.min(max_window_bytes));
        Self {
            reader,
            total_len,
            window_start: 0,
            window_len: 0,
            buf: vec![0u8; cap],
            cancel,
        }
    }

    const fn len(&self) -> u64 {
        self.total_len
    }

    const fn capacity(&self) -> usize {
        self.buf.len()
    }

    /// Return a borrowed slice of `len` bytes starting at `offset`, refilling the window when
    /// `[offset..offset + len)` is not fully contained in the cached window.
    ///
    /// Callers must ensure `len <= self.capacity()`.
    fn read_slice(&mut self, offset: u64, len: usize, context: &'static str) -> BakResult<&[u8]> {
        if len == 0 {
            return Ok(&[]);
        }
        let len_u64 = u64::try_from(len).map_err(|_| BakError::Overflow { context })?;
        let end = offset
            .checked_add(len_u64)
            .ok_or(BakError::Overflow { context })?;
        let offset_usize = usize::try_from(offset).unwrap_or(usize::MAX);
        if end > self.total_len {
            return Err(BakError::UnexpectedEof {
                context,
                offset: offset_usize,
                needed: len,
            });
        }
        if len > self.buf.len() {
            return Err(BakError::Overflow { context });
        }

        let window_len_u64 =
            u64::try_from(self.window_len).map_err(|_| BakError::Overflow { context })?;
        let window_end = self
            .window_start
            .checked_add(window_len_u64)
            .ok_or(BakError::Overflow { context })?;
        if offset < self.window_start || end > window_end {
            if self.cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            let avail = self.total_len.saturating_sub(offset);
            let fill_len = usize::try_from(avail).map_or(self.buf.len(), |a| a.min(self.buf.len()));
            self.window_len = 0;
            let fill_buf = self
                .buf
                .get_mut(..fill_len)
                .ok_or(BakError::Overflow { context })?;
            read_range_checked(self.reader, offset, fill_buf, context)?;
            self.window_start = offset;
            self.window_len = fill_len;
        }

        let rel_start_u64 = offset
            .checked_sub(self.window_start)
            .ok_or(BakError::Overflow { context })?;
        let rel_start =
            usize::try_from(rel_start_u64).map_err(|_| BakError::Overflow { context })?;
        let rel_end = rel_start
            .checked_add(len)
            .ok_or(BakError::Overflow { context })?;
        self.buf
            .get(rel_start..rel_end)
            .ok_or(BakError::UnexpectedEof {
                context,
                offset: offset_usize,
                needed: len,
            })
    }

    /// Fill `dst` with exact bytes starting at `offset`, using the sliding window when
    /// `dst.len() <= self.capacity()` and falling back to a direct bounded read otherwise.
    fn read_exact(&mut self, offset: u64, dst: &mut [u8], context: &'static str) -> BakResult<()> {
        if dst.is_empty() {
            return Ok(());
        }
        if dst.len() > self.buf.len() {
            if self.cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(BakError::Core(CoreError::Cancelled));
            }
            return read_range_checked(self.reader, offset, dst, context);
        }
        let slice = self.read_slice(offset, dst.len(), context)?;
        dst.copy_from_slice(slice);
        Ok(())
    }
}

fn parse_seek_index_trailer_from_reader<R: BakReadAt + ?Sized>(
    window: &mut SlidingWindowReader<'_, R>,
    off: u64,
    seek_index: &mut Vec<SeekIndexEntry>,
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
    window.read_exact(off, &mut hdr, "mssqlbak_seek_index_header")?;

    let raw_count = read_u32_le(&hdr, 28).ok_or(BakError::UnexpectedEof {
        context: "mssqlbak_seek_index_header",
        offset: usize::try_from(off).unwrap_or(usize::MAX),
        needed: 40,
    })?;
    let count = usize::try_from(raw_count).map_err(|_| BakError::Overflow {
        context: "seek_index_count",
    })?;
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
    if entries_end > window.len() {
        return Err(BakError::UnexpectedEof {
            context: "mssqlbak_seek_index_entries",
            offset: usize::try_from(hdr_end).unwrap_or(usize::MAX),
            needed: entries_bytes,
        });
    }

    // Read seek-index entries in bounded 16-byte-aligned batches from the sliding window.
    let batch_cap = (window.capacity() / 16) * 16;
    let mut cursor = hdr_end;
    let mut remaining = entries_bytes;
    while remaining > 0 {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        if batch_cap == 0 {
            let mut pair = [0u8; 16];
            window.read_exact(cursor, &mut pair, "mssqlbak_seek_index_entries")?;
            let (chunks, _) = pair.as_chunks::<8>();
            let uncompressed_offset = u64::from_le_bytes(chunks[0]);
            let compressed_offset = u64::from_le_bytes(chunks[1]);
            seek_index.push(SeekIndexEntry {
                uncompressed_offset,
                compressed_offset,
            });
            cursor = cursor.checked_add(16).ok_or(BakError::Overflow {
                context: "seek_index_cursor",
            })?;
            remaining -= 16;
            continue;
        }
        let step = remaining.min(batch_cap);
        let buf = window.read_slice(cursor, step, "mssqlbak_seek_index_entries")?;
        for pair in buf.as_chunks::<16>().0 {
            let (chunks, _) = pair.as_chunks::<8>();
            let uncompressed_offset = u64::from_le_bytes(chunks[0]);
            let compressed_offset = u64::from_le_bytes(chunks[1]);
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
    let reader = SliceReader(data);
    let mut window = SlidingWindowReader::new(&reader, CONTAINER_HEADER_READ_BUF_BYTES, None);
    let end = parse_seek_index_trailer_from_reader(
        &mut window,
        u64::try_from(off).map_err(|_| BakError::Overflow {
            context: "seek_index_off_u64",
        })?,
        seek_index,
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

        let mut xpress = XpressHuffmanDecoder::new();
        let mut zstd = None;
        let mut comp_scratch = Vec::new();
        let mut out = Vec::new();
        c.decompress_chunk_range_from_reader_with_cap(
            &SliceReader(&buf),
            0,
            c.chunks.len(),
            1024 * 1024,
            DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
            &mut xpress,
            &mut zstd,
            &mut comp_scratch,
            &mut out,
            None,
        )
        .expect("decompress");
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

    #[test]
    fn decompresses_real_zstd_mssqlbak_v2_container_and_rejects_bomb() {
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

        let mut xpress = XpressHuffmanDecoder::new();
        let mut zstd = None;
        let mut comp_scratch = Vec::new();
        let mut decoded = Vec::new();
        container
            .decompress_chunk_range_from_reader_with_cap(
                &SliceReader(&buf),
                0,
                container.chunks.len(),
                1024 * 1024,
                DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                &mut xpress,
                &mut zstd,
                &mut comp_scratch,
                &mut decoded,
                None,
            )
            .expect("zstd decode");
        assert_eq!(&decoded[0..8192], chunk1_plain.as_slice());
        assert_eq!(&decoded[8192..16384], chunk2_plain.as_slice());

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
        let bomb_container = BakContainer::parse(&bomb).expect("parse bomb container");
        assert!(matches!(
            bomb_container.decompress_chunk_range_from_reader_with_cap(
                &SliceReader(&bomb),
                0,
                bomb_container.chunks.len(),
                1024 * 1024,
                DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                &mut xpress,
                &mut zstd,
                &mut comp_scratch,
                &mut decoded,
                None,
            ),
            Err(BakError::DecompressionBomb { .. })
        ));
    }

    fn build_multi_chunk_xpress_bak(num_chunks: usize, chunk_sectors: u32) -> (Vec<u8>, Vec<u8>) {
        let chunk_len = usize::try_from(chunk_sectors).expect("usize") * SECTOR_SIZE;
        // Single-symbol canonical Huffman table: 'A' has 1-bit code `0`.
        let mut table = [0u8; 256];
        let sym = usize::from(b'A');
        let byte_idx = sym / 2;
        if sym.is_multiple_of(2) {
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
        let max_expected_reads = buf.len().div_ceil(CONTAINER_HEADER_READ_BUF_BYTES) + 2;
        assert!(
            recorded.len() <= max_expected_reads,
            "expected at most {max_expected_reads} windowed reads, got {} ({recorded:?})",
            recorded.len()
        );
        assert!(
            recorded
                .iter()
                .all(|&(_, len)| len <= CONTAINER_HEADER_READ_BUF_BYTES),
            "every sliding-window read must stay <= CONTAINER_HEADER_READ_BUF_BYTES ({CONTAINER_HEADER_READ_BUF_BYTES}): {recorded:?}"
        );
    }

    #[test]
    fn parse_from_reader_uses_bounded_sliding_window_over_1000_chunks() {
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

        let (buf, _) = build_multi_chunk_xpress_bak(1_200, 16);
        let expected = BakContainer::parse(&buf).expect("slice parse");
        assert_eq!(expected.chunks.len(), 1_200);

        let reader = RecordingReader {
            data: buf.clone(),
            ranges: Mutex::new(Vec::new()),
        };
        let streamed = BakContainer::parse_from_reader(&reader, None).expect("reader parse");
        assert_eq!(streamed, expected);

        let recorded = reader.ranges.lock().expect("lock").clone();
        let max_expected_reads = buf.len().div_ceil(CONTAINER_HEADER_READ_BUF_BYTES) + 2;
        assert!(
            recorded.len() <= max_expected_reads,
            "expected read_exact_at calls ({}) <= ceil(file_size / window_size) + 2 ({max_expected_reads}) for 1,200 chunks",
            recorded.len()
        );
        assert!(
            recorded
                .iter()
                .all(|&(_, len)| len <= CONTAINER_HEADER_READ_BUF_BYTES),
            "every read must stay <= CONTAINER_HEADER_READ_BUF_BYTES ({CONTAINER_HEADER_READ_BUF_BYTES})"
        );
    }

    #[test]
    fn sliding_window_handles_boundary_straddling_and_oversized_fallback() {
        // Build a container containing compressed chunks, uncompressed chunks, a 0x2c seek-index
        // trailer with multiple entries, an SFMB block, and trailing zero-padding.
        let (mut buf, _) = build_multi_chunk_xpress_bak(8, 16);
        let base_parsed = BakContainer::parse(&buf).expect("parse base");
        let last_chunk = base_parsed.chunks.last().expect("last chunk");
        buf.truncate(last_chunk.payload_offset + last_chunk.payload_len);

        // Append one uncompressed 512-byte chunk.
        let w0_raw: u32 = u32::from(FLAG_UNCOMPRESSED_CHUNK) | (1u32 << 8);
        buf.extend_from_slice(&w0_raw.to_le_bytes());
        buf.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
        buf.extend_from_slice(&vec![0x55u8; 512]);

        // Append a 0x2c seek-index trailer with 12 entries (40 + 192 = 232 bytes).
        let mut trailer = vec![0u8; 40 + 12 * 16];
        trailer[0] = FLAG_SEGMENT_END_WITH_INDEX;
        trailer[28..32].copy_from_slice(&12u32.to_le_bytes());
        for i in 0..12u64 {
            let off = 40 + usize::try_from(i).expect("usize") * 16;
            trailer[off..off + 8].copy_from_slice(&(i * 8192).to_le_bytes());
            trailer[off + 8..off + 16].copy_from_slice(&(i * 1024).to_le_bytes());
        }
        buf.extend_from_slice(&trailer);
        let aligned = align_up_strict(buf.len() - 1, TAPE_BLOCK_ALIGN).expect("align");
        buf.resize(aligned, 0);

        // Append an SFMB block and a trailing 4 KiB zero-padding block.
        let mut sfmb = vec![0u8; 4096];
        sfmb[0..4].copy_from_slice(b"SFMB");
        buf.extend_from_slice(&sfmb);
        buf.extend_from_slice(&vec![0u8; 4096]);

        let expected = BakContainer::parse(&buf).expect("baseline parse");
        let format = detect_format(&buf).expect("detect format");
        let reader = SliceReader(&buf);

        // Exercise tiny (direct fallback for 40-byte 0x2c header and 16-byte entries),
        // prime/unaligned (straddling boundaries), and medium window sizes.
        for window_bytes in [8usize, 16, 39, 64, 127, 512, 4096] {
            let parsed = BakContainer::parse_mssqlbak_v2_from_reader_with_window(
                &reader,
                format,
                window_bytes,
                None,
                None,
            )
            .expect("windowed parse");
            assert_eq!(
                parsed, expected,
                "window_bytes={window_bytes} produced mismatched BakContainer"
            );
        }

        // Non-zero byte in trailing zero-padding must return exact InvalidContainer error.
        let mut bad_pad = buf.clone();
        let pad_start = bad_pad.len() - 4096;
        bad_pad[pad_start + 123] = 0xFF;
        let bad_err = BakContainer::parse_mssqlbak_v2_from_reader_with_window(
            &SliceReader(&bad_pad),
            format,
            64,
            None,
            None,
        )
        .expect_err("non-zero trailing padding must fail");
        assert!(matches!(
            bad_err,
            BakError::InvalidContainer { offset, .. } if offset == pad_start
        ));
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

        // Span multiple 256 KiB windows (~780 KiB => 4 windows + 1 magic read = 5 total reads).
        let (bak, _) = build_multi_chunk_xpress_bak(600, 16);
        let full_windows = bak.len().div_ceil(CONTAINER_HEADER_READ_BUF_BYTES);
        assert!(full_windows >= 3, "expected container to span >= 3 windows");

        let cancel = CancellationToken::new();
        let reader = CancellingReader {
            data: bak,
            cancel: cancel.clone(),
            reads: AtomicUsize::new(0),
            cancel_on_read: 2,
        };

        let err = BakContainer::parse_from_reader(&reader, Some(&cancel));
        assert!(
            matches!(err, Err(BakError::Core(CoreError::Cancelled))),
            "expected Cancelled, got {err:?}"
        );
        assert_eq!(
            reader.reads.load(Ordering::SeqCst),
            2,
            "parser should stop immediately after cancellation during the first window"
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
        let mut out = Vec::new();

        let max_out = usize::try_from(container.total_uncompressed_bytes).expect("usize");
        container
            .decompress_chunk_range_from_reader_with_cap(
                &reader,
                0,
                container.chunks.len(),
                max_out,
                DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
                &mut xpress,
                &mut zstd,
                &mut comp_scratch,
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

    #[test]
    fn budgeted_parse_charges_chunk_index_and_fails_when_it_does_not_fit() {
        // Uncompressed one-sector chunks: chunk header plus 512 payload bytes.
        let mut raw = vec![0u8; MSSQLBAK_HEADER_SIZE];
        raw[0..8].copy_from_slice(MSSQLBAK_MAGIC);
        raw[8..12].copy_from_slice(&MSSQLBAK_VERSION_2.to_le_bytes());
        raw[12..16].copy_from_slice(&3u32.to_le_bytes());
        for _ in 0..100 {
            raw.extend_from_slice(&[FLAG_UNCOMPRESSED_CHUNK, 1, 0, 0]);
            raw.extend_from_slice(&[0u8; CHUNK_HEADER_SIZE - 4]);
            raw.extend_from_slice(&[0u8; SECTOR_SIZE]);
        }
        let reader = SliceReader(&raw);
        let cancel = CancellationToken::new();
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        let expected = BakContainer::parse(&raw).expect("unbudgeted parse");
        assert_eq!(expected.chunks.len(), 100);

        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let (container, permit) =
            BakContainer::parse_from_reader_budgeted(&reader, &cancel, &budget, rt.handle())
                .expect("fits");
        let permit = permit.expect("chunk index permit");
        assert_eq!(container.chunks, expected.chunks);
        assert_eq!(
            permit.bytes(),
            container.chunks.capacity() * std::mem::size_of::<CompressedChunkDesc>()
        );
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);

        let tight = ByteBudget::new(1024).expect("budget");
        let err = BakContainer::parse_from_reader_budgeted(&reader, &cancel, &tight, rt.handle())
            .expect_err("index larger than the budget");
        assert!(matches!(
            err,
            BakError::Core(CoreError::BudgetExceeded { .. })
        ));
        assert_eq!(tight.stats().in_use, 0);
    }

    #[test]
    fn chunk_index_budget_grows_geometrically_and_trims_after_parse() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        let cancel = CancellationToken::new();
        let count = 200_000usize;
        let elem_size = std::mem::size_of::<CompressedChunkDesc>();
        let budget = ByteBudget::new(count.next_power_of_two() * elem_size).expect("budget");
        let mut chunk_budget = ChunkIndexBudget {
            budget: &budget,
            cancel: &cancel,
            rt_handle: rt.handle(),
            permit: None,
        };
        let mut chunks = Vec::new();
        let mut reallocs = 0usize;
        let mut total_copied = 0usize;
        let mut prev_cap = 0usize;

        for i in 0..count {
            chunk_budget.reserve_one(&mut chunks).expect("reserve_one");
            if chunks.capacity() != prev_cap {
                reallocs += 1;
                total_copied += chunks.len();
                prev_cap = chunks.capacity();
                assert_eq!(
                    chunk_budget.permit.as_ref().map_or(0, BudgetPermit::bytes),
                    prev_cap * elem_size
                );
            }
            chunks.push(CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Uncompressed,
                payload_offset: i,
                payload_len: SECTOR_SIZE,
                uncompressed_offset: 0,
                uncompressed_len: SECTOR_SIZE,
            });
        }

        assert!(
            reallocs <= 20,
            "expected O(log N) reallocations for {count} chunks, got {reallocs}"
        );
        assert!(
            total_copied < count * 4,
            "expected O(N) total copied descriptors, got {total_copied}"
        );

        chunks.shrink_to_fit();
        chunk_budget
            .trim_to_capacity(chunks.capacity())
            .expect("trim");
        assert_eq!(chunks.capacity(), count);
        assert_eq!(
            chunk_budget.permit.as_ref().map_or(0, BudgetPermit::bytes),
            count * elem_size
        );
        drop(chunk_budget);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn chunk_index_budget_halves_near_cap_and_rejects_when_full() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        let cancel = CancellationToken::new();
        let max_entries = 1_500usize;
        let elem_size = std::mem::size_of::<CompressedChunkDesc>();
        let budget = ByteBudget::new(max_entries * elem_size).expect("budget");
        let mut chunk_budget = ChunkIndexBudget {
            budget: &budget,
            cancel: &cancel,
            rt_handle: rt.handle(),
            permit: None,
        };
        let mut chunks = Vec::new();
        let mut reallocs = 0usize;
        let mut prev_cap = 0usize;

        for i in 0..max_entries {
            chunk_budget.reserve_one(&mut chunks).expect("fits cap");
            if chunks.capacity() != prev_cap {
                reallocs += 1;
                prev_cap = chunks.capacity();
            }
            chunks.push(CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Uncompressed,
                payload_offset: i,
                payload_len: SECTOR_SIZE,
                uncompressed_offset: 0,
                uncompressed_len: SECTOR_SIZE,
            });
        }

        assert!(
            reallocs <= 20,
            "halving near cap should avoid reserve_exact(1) thrashing, got {reallocs} reallocs"
        );
        assert!(budget.stats().peak_in_use <= budget.capacity());
        assert_eq!(
            chunk_budget.permit.as_ref().map_or(0, BudgetPermit::bytes),
            max_entries * elem_size
        );

        let err = chunk_budget
            .reserve_one(&mut chunks)
            .expect_err("must reject when budget is full");
        assert!(matches!(
            err,
            BakError::Core(CoreError::BudgetExceeded { .. })
        ));
        drop(chunk_budget);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn budgeted_parse_handles_120k_chunks_with_trimmed_permit() {
        #[derive(Debug)]
        struct SyntheticChunksReader {
            num_chunks: usize,
        }
        impl BakReadAt for SyntheticChunksReader {
            fn len(&self) -> u64 {
                u64::try_from(
                    MSSQLBAK_HEADER_SIZE + self.num_chunks * (CHUNK_HEADER_SIZE + SECTOR_SIZE),
                )
                .expect("u64")
            }
            fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
                let start = usize::try_from(offset).expect("usize");
                let chunk_stride = CHUNK_HEADER_SIZE + SECTOR_SIZE;
                for (idx, slot) in buf.iter_mut().enumerate() {
                    let pos = start + idx;
                    *slot = if pos < MSSQLBAK_HEADER_SIZE {
                        match pos {
                            0..8 => MSSQLBAK_MAGIC[pos],
                            8..12 => MSSQLBAK_VERSION_2.to_le_bytes()[pos - 8],
                            12..16 => 3u32.to_le_bytes()[pos - 12],
                            _ => 0,
                        }
                    } else {
                        match (pos - MSSQLBAK_HEADER_SIZE) % chunk_stride {
                            0 => FLAG_UNCOMPRESSED_CHUNK,
                            1 => 1,
                            _ => 0,
                        }
                    };
                }
                Ok(())
            }
        }

        let num_chunks = 120_000usize;
        let elem_size = std::mem::size_of::<CompressedChunkDesc>();
        let reader = SyntheticChunksReader { num_chunks };
        let cancel = CancellationToken::new();
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        let budget = ByteBudget::new(num_chunks.next_power_of_two() * elem_size).expect("budget");

        let (container, permit) =
            BakContainer::parse_from_reader_budgeted(&reader, &cancel, &budget, rt.handle())
                .expect("120k chunks fit");
        let permit = permit.expect("permit");
        assert_eq!(container.chunks.len(), num_chunks);
        assert_eq!(container.chunks.capacity(), num_chunks);
        assert_eq!(permit.bytes(), num_chunks * elem_size);
        assert!(budget.stats().peak_in_use <= budget.capacity());
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }
}
