//! Clean-room Microsoft Tape Format (MTF 1.0) parser with SQL Server stream extensions
//! (`MSCI`/`MQCI`, `MSDA`/`MQDA`, `MSTL`/`MQTL`, `MSLS`, `SPAD`, `APAD`, `SFMB`).
//!
//! Reference: Microsoft Tape Format (MTF) Specification Version 1.00a and clean-room analysis
//! documented in `docs/formats/mssql-bak-container.md`.

use std::ops::ControlFlow;

use crate::error::{BakError, BakResult};
use crate::page::PAGE_SIZE;

/// Fixed size of an MTF 1.0 Common Descriptor Block (`DBLK`) header in bytes.
pub const MTF_DBLK_HEADER_SIZE: usize = 52;

/// Fixed size of an MTF 1.0 Stream (`STREAM`) header in bytes.
pub const MTF_STREAM_HEADER_SIZE: usize = 22;

/// Maximum carry-buffer size retained by [`MtfStreamParser`] across adjacent window boundaries
/// (one 8 KiB SQL Server page).
pub const MTF_CARRY_BUFFER_BYTES: usize = PAGE_SIZE;

/// Default Soft Filemark Block (`SFMB`) advance size when `offset_to_first_event == 0`.
const DEFAULT_SFMB_SIZE: usize = 4096;

/// Loop cap on total MTF descriptor blocks visited in one scan.
const MAX_MTF_BLOCKS: usize = 1_000_000;

/// Loop cap on streams inside a single MTF descriptor block.
const MAX_STREAMS_PER_BLOCK: usize = 65_536;

/// Parsed 52-byte MTF 1.0 Common Descriptor Block (`DBLK`) header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MtfBlockHeader {
    /// 4-byte ASCII block type tag (`TAPE`, `SSET`, `VOLB`, `MSCI`, `MSDA`, `ESET`, `SFMB`, etc.).
    pub tag: [u8; 4],
    /// Block attribute bitmask (`offset +4`).
    pub block_attributes: u32,
    /// Byte offset from start of this DBLK to its first stream (or SFMB size for `SFMB`) (`+8`).
    pub offset_to_first_stream: u16,
    /// Originating OS identifier (`+10`).
    pub os_id: u8,
    /// Originating OS version (`+11`).
    pub os_version: u8,
    /// Displayable data size (`+12`).
    pub displayable_size: u64,
    /// Format logical address (`+20`).
    pub format_logical_address: u64,
}

impl MtfBlockHeader {
    /// Parse a 52-byte MTF `DBLK` header starting at `offset` within `data`.
    ///
    /// # Errors
    /// Returns [`BakError::UnexpectedEof`] or [`BakError::InvalidMtf`] if truncated or non-ASCII.
    pub fn parse(data: &[u8], offset: usize) -> BakResult<Self> {
        let end = offset
            .checked_add(MTF_DBLK_HEADER_SIZE)
            .ok_or(BakError::Overflow {
                context: "mtf_dblk_end",
            })?;
        let hdr = data.get(offset..end).ok_or(BakError::UnexpectedEof {
            context: "mtf_dblk_header",
            offset,
            needed: MTF_DBLK_HEADER_SIZE,
        })?;

        let tag = [hdr[0], hdr[1], hdr[2], hdr[3]];
        if !tag.iter().all(u8::is_ascii_uppercase) {
            return Err(BakError::InvalidMtf {
                offset,
                detail: "DBLK tag is not 4 uppercase ASCII characters",
            });
        }

        let block_attributes = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
        let offset_to_first_stream = u16::from_le_bytes([hdr[8], hdr[9]]);
        let os_id = hdr[10];
        let os_version = hdr[11];
        let displayable_size = u64::from_le_bytes([
            hdr[12], hdr[13], hdr[14], hdr[15], hdr[16], hdr[17], hdr[18], hdr[19],
        ]);
        let format_logical_address = u64::from_le_bytes([
            hdr[20], hdr[21], hdr[22], hdr[23], hdr[24], hdr[25], hdr[26], hdr[27],
        ]);

        Ok(Self {
            tag,
            block_attributes,
            offset_to_first_stream,
            os_id,
            os_version,
            displayable_size,
            format_logical_address,
        })
    }
}

/// Parsed 22-byte MTF 1.0 Stream (`STREAM`) header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MtfStreamHeader {
    /// 4-byte ASCII stream identifier (`MQDA`, `MQCI`, `SPAD`, `APAD`, `RAID`, `CSUM`, etc.).
    pub tag: [u8; 4],
    /// File-system stream attributes (`+4`).
    pub fs_attributes: u16,
    /// Media-format stream attributes (`+6`).
    pub media_attributes: u16,
    /// Payload length in bytes immediately following the 22-byte header (`+8`).
    pub length: u64,
    /// Stream encryption algorithm (`0` = none) (`+16`).
    pub encryption_algorithm: u16,
    /// Stream compression algorithm (`0` = none) (`+18`).
    pub compression_algorithm: u16,
    /// Header checksum (`+20`).
    pub checksum: u16,
}

impl MtfStreamHeader {
    /// Parse a 22-byte MTF `STREAM` header starting at `offset` within `data`.
    ///
    /// # Errors
    /// Returns [`BakError::UnexpectedEof`] or [`BakError::InvalidMtf`] on invalid bytes.
    pub fn parse(data: &[u8], offset: usize) -> BakResult<Self> {
        let end = offset
            .checked_add(MTF_STREAM_HEADER_SIZE)
            .ok_or(BakError::Overflow {
                context: "mtf_stream_hdr_end",
            })?;
        let hdr = data.get(offset..end).ok_or(BakError::UnexpectedEof {
            context: "mtf_stream_header",
            offset,
            needed: MTF_STREAM_HEADER_SIZE,
        })?;

        let tag = [hdr[0], hdr[1], hdr[2], hdr[3]];
        if !tag.iter().all(u8::is_ascii_graphic) {
            return Err(BakError::InvalidMtf {
                offset,
                detail: "MTF stream identifier is not printable ASCII",
            });
        }

        let fs_attributes = u16::from_le_bytes([hdr[4], hdr[5]]);
        let media_attributes = u16::from_le_bytes([hdr[6], hdr[7]]);
        let length = u64::from_le_bytes([
            hdr[8], hdr[9], hdr[10], hdr[11], hdr[12], hdr[13], hdr[14], hdr[15],
        ]);
        let encryption_algorithm = u16::from_le_bytes([hdr[16], hdr[17]]);
        let compression_algorithm = u16::from_le_bytes([hdr[18], hdr[19]]);
        let checksum = u16::from_le_bytes([hdr[20], hdr[21]]);

        Ok(Self {
            tag,
            fs_attributes,
            media_attributes,
            length,
            encryption_algorithm,
            compression_algorithm,
            checksum,
        })
    }
}

/// Zero-copy visitor invoking `on_page(mtf_byte_offset, page_slice)` for every 8 KiB SQL Server
/// page carried inside `MQDA` streams of an uncompressed MTF byte buffer.
///
/// Stops visiting immediately when `on_page` returns `Ok(ControlFlow::Break(()))`.
/// Validates all MTF DBLK and STREAM boundaries visited before termination, rejects encrypted
/// streams in P0, and enforces strict forward progress and loop caps.
///
/// # Errors
/// Returns [`BakError`] if the MTF structure is corrupt, truncated, or exceeds loop caps.
pub fn iter_mqda_pages_with_offsets<'a, F>(mtf_bytes: &'a [u8], mut on_page: F) -> BakResult<()>
where
    F: FnMut(u64, &'a [u8]) -> BakResult<ControlFlow<()>>,
{
    let mut off = 0usize;
    let mut blocks_visited = 0usize;

    while off < mtf_bytes.len() {
        blocks_visited += 1;
        if blocks_visited > MAX_MTF_BLOCKS {
            return Err(BakError::DecompressionBomb {
                context: "mtf_block_count",
                actual: blocks_visited,
                limit: MAX_MTF_BLOCKS,
            });
        }

        // Trailing all-zero padding at end of buffer is harmless if smaller than a DBLK header.
        if mtf_bytes.len() - off < MTF_DBLK_HEADER_SIZE {
            if mtf_bytes
                .get(off..)
                .is_some_and(|tail| tail.iter().all(|&b| b == 0))
            {
                break;
            }
            return Err(BakError::UnexpectedEof {
                context: "mtf_dblk",
                offset: off,
                needed: MTF_DBLK_HEADER_SIZE,
            });
        }

        let block = MtfBlockHeader::parse(mtf_bytes, off)?;

        if &block.tag == b"SFMB" {
            let advance = if block.offset_to_first_stream == 0 {
                DEFAULT_SFMB_SIZE
            } else {
                usize::from(block.offset_to_first_stream)
            };
            if advance < MTF_DBLK_HEADER_SIZE {
                return Err(BakError::InvalidMtf {
                    offset: off,
                    detail: "SFMB advance length smaller than DBLK header",
                });
            }
            let next_off = off.checked_add(advance).ok_or(BakError::Overflow {
                context: "mtf_sfmb_next",
            })?;
            if next_off > mtf_bytes.len() {
                return Err(BakError::UnexpectedEof {
                    context: "mtf_sfmb_block",
                    offset: off,
                    needed: advance,
                });
            }
            off = next_off;
            continue;
        }

        let first_stream = usize::from(block.offset_to_first_stream);
        if first_stream < MTF_DBLK_HEADER_SIZE {
            return Err(BakError::InvalidMtf {
                offset: off,
                detail: "offset_to_first_stream is smaller than 52-byte DBLK header",
            });
        }

        let s_off = off.checked_add(first_stream).ok_or(BakError::Overflow {
            context: "mtf_first_stream_offset",
        })?;
        if s_off > mtf_bytes.len() {
            return Err(BakError::UnexpectedEof {
                context: "mtf_first_stream",
                offset: off,
                needed: first_stream,
            });
        }

        match visit_dblk_streams(mtf_bytes, s_off, &mut on_page)? {
            ControlFlow::Continue(next_off) => off = next_off,
            ControlFlow::Break(()) => break,
        }
    }

    Ok(())
}

fn visit_dblk_streams<'a, F>(
    mtf_bytes: &'a [u8],
    mut s_off: usize,
    on_page: &mut F,
) -> BakResult<ControlFlow<(), usize>>
where
    F: FnMut(u64, &'a [u8]) -> BakResult<ControlFlow<()>>,
{
    let mut streams_visited = 0usize;

    while s_off < mtf_bytes.len() {
        streams_visited += 1;
        if streams_visited > MAX_STREAMS_PER_BLOCK {
            return Err(BakError::DecompressionBomb {
                context: "mtf_streams_per_block",
                actual: streams_visited,
                limit: MAX_STREAMS_PER_BLOCK,
            });
        }

        let stream = MtfStreamHeader::parse(mtf_bytes, s_off)?;
        if stream.encryption_algorithm != 0 {
            return Err(BakError::UnsupportedFeature {
                detail: "encrypted MTF backup streams are not supported in P0",
            });
        }
        if stream.compression_algorithm != 0 {
            return Err(BakError::UnsupportedFeature {
                detail: "MTF-level stream compression is not supported in P0",
            });
        }

        let data_len = usize::try_from(stream.length).map_err(|_| BakError::Overflow {
            context: "mtf_stream_len",
        })?;
        let data_start = s_off
            .checked_add(MTF_STREAM_HEADER_SIZE)
            .ok_or(BakError::Overflow {
                context: "mtf_stream_data_start",
            })?;
        let data_end = data_start.checked_add(data_len).ok_or(BakError::Overflow {
            context: "mtf_stream_data_end",
        })?;
        if data_end > mtf_bytes.len() {
            return Err(BakError::UnexpectedEof {
                context: "mtf_stream_payload",
                offset: data_start,
                needed: data_len,
            });
        }

        if &stream.tag == b"MQDA" && data_len >= PAGE_SIZE {
            // SQL Server places a small alignment prefix (typically 2 zero bytes after the
            // 22-byte stream header) so the 8 KiB database pages start on 4 KiB boundaries.
            let prefix = data_len % PAGE_SIZE;
            let pages_start = data_start.checked_add(prefix).ok_or(BakError::Overflow {
                context: "mqda_pages_start",
            })?;
            if let Some(pages_slice) = mtf_bytes.get(pages_start..data_end) {
                for (idx, page) in pages_slice.as_chunks::<PAGE_SIZE>().0.iter().enumerate() {
                    let page_off = pages_start
                        .checked_add(idx.checked_mul(PAGE_SIZE).ok_or(BakError::Overflow {
                            context: "mqda_page_offset_mul",
                        })?)
                        .ok_or(BakError::Overflow {
                            context: "mqda_page_offset_add",
                        })?;
                    let page_off_u64 = u64::try_from(page_off).map_err(|_| BakError::Overflow {
                        context: "mqda_page_offset_u64",
                    })?;
                    if on_page(page_off_u64, page.as_slice())?.is_break() {
                        return Ok(ControlFlow::Break(()));
                    }
                }
            }
        }

        // Advance to next 4-byte aligned stream offset (MTF 1.0 §9.3).
        let aligned_next = align_up_4(data_end)?;
        if aligned_next <= s_off {
            return Err(BakError::InvalidMtf {
                offset: s_off,
                detail: "MTF stream offset failed to advance",
            });
        }

        if &stream.tag == b"SPAD" {
            return Ok(ControlFlow::Continue(aligned_next));
        }
        s_off = aligned_next;
    }

    Ok(ControlFlow::Continue(s_off))
}

/// Zero-copy visitor invoking `on_page` for every 8 KiB SQL Server page carried inside `MQDA`
/// streams of an uncompressed MTF byte buffer.
///
/// # Errors
/// Returns [`BakError`] if the MTF structure is corrupt, truncated, or exceeds loop caps.
#[cfg(any(test, feature = "test-support"))]
pub fn iter_mqda_pages<'a, F>(mtf_bytes: &'a [u8], mut on_page: F) -> BakResult<()>
where
    F: FnMut(&'a [u8]) -> BakResult<()>,
{
    iter_mqda_pages_with_offsets(mtf_bytes, |_off, page| {
        on_page(page)?;
        Ok(ControlFlow::Continue(()))
    })
}

/// Collect zero-copy references to all 8 KiB SQL Server pages found inside `MQDA` streams of
/// `mtf_bytes`.
///
/// # Errors
/// Returns [`BakError`] if the MTF stream is malformed or truncated.
#[cfg(any(test, feature = "test-support"))]
pub fn extract_mqda_pages(mtf_bytes: &[u8]) -> BakResult<Vec<&[u8]>> {
    let mut pages = Vec::new();
    iter_mqda_pages(mtf_bytes, |page| {
        pages.push(page);
        Ok(())
    })?;
    Ok(pages)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AfterAlign {
    ExpectDblk,
    ExpectStream,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AfterSkip {
    ExpectDblk,
    ExpectStream,
    ReadMqdaPages {
        pages_remaining: u64,
        pad_after: u64,
        stream_data_start: u64,
        stream_data_len: usize,
    },
    SkipAlignPad {
        remaining: u64,
        next: AfterAlign,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParserState {
    ExpectDblk,
    ExpectStream,
    SkipBytes {
        remaining: u64,
        context: &'static str,
        start_offset: u64,
        needed: usize,
        next: AfterSkip,
    },
    ReadMqdaPages {
        pages_remaining: u64,
        pad_after: u64,
        stream_data_start: u64,
        stream_data_len: usize,
    },
    SkipAlignPad {
        remaining: u64,
        next: AfterAlign,
    },
    Stopped,
}

/// Incremental streaming MTF 1.0 parser that emits `(mtf_byte_offset, page_slice)` for every
/// 8 KiB SQL Server page inside `MQDA` streams across arbitrary window boundaries.
///
/// Uses a bounded carry buffer of at most [`MTF_CARRY_BUFFER_BYTES`] (8 KiB) to reassemble
/// 52-byte `DBLK` headers, 22-byte `STREAM` headers, and 8 KiB `MQDA` pages that straddle
/// adjacent windows, while slicing complete pages zero-copy directly from each incoming window.
#[derive(Debug)]
pub struct MtfStreamParser {
    state: ParserState,
    global_offset: u64,
    blocks_visited: usize,
    streams_visited: usize,
    carry: Vec<u8>,
}

impl Default for MtfStreamParser {
    fn default() -> Self {
        Self::new()
    }
}

impl MtfStreamParser {
    /// Construct a fresh incremental MTF parser starting at logical MTF offset `0`.
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: ParserState::ExpectDblk,
            global_offset: 0,
            blocks_visited: 0,
            streams_visited: 0,
            carry: Vec::with_capacity(MTF_CARRY_BUFFER_BYTES),
        }
    }

    /// Feed the next contiguous uncompressed MTF window `chunk` into the parser, invoking
    /// `on_page(mtf_byte_offset, page_slice)` for every complete 8 KiB `MQDA` page encountered.
    ///
    /// Stops immediately and returns `Ok(ControlFlow::Break(()))` if `on_page` requests early
    /// termination.
    ///
    /// # Errors
    /// Returns [`BakError`] if the MTF structure is corrupt, uses unsupported stream encryption
    /// or compression, overflows offsets, or exceeds loop caps.
    #[expect(clippy::too_many_lines)]
    pub fn push<F>(&mut self, chunk: &[u8], on_page: &mut F) -> BakResult<ControlFlow<()>>
    where
        F: FnMut(u64, &[u8]) -> BakResult<ControlFlow<()>>,
    {
        let mut pos = 0usize;

        while pos < chunk.len() {
            match self.state {
                ParserState::Stopped => return Ok(ControlFlow::Break(())),
                ParserState::ExpectDblk => {
                    let Some(hdr_len_ready) =
                        Self::collect_fixed(chunk, &mut pos, &mut self.carry, MTF_DBLK_HEADER_SIZE)
                    else {
                        break;
                    };
                    let hdr_slice = match hdr_len_ready {
                        FixedSlice::Direct(start) => chunk
                            .get(start..start + MTF_DBLK_HEADER_SIZE)
                            .ok_or(BakError::Overflow {
                                context: "mtf_dblk_direct_slice",
                            })?,
                        FixedSlice::Carry => self.carry.as_slice(),
                    };

                    self.blocks_visited += 1;
                    if self.blocks_visited > MAX_MTF_BLOCKS {
                        return Err(BakError::DecompressionBomb {
                            context: "mtf_block_count",
                            actual: self.blocks_visited,
                            limit: MAX_MTF_BLOCKS,
                        });
                    }

                    let block_start = self.global_offset;
                    let block_start_usize = usize::try_from(block_start).unwrap_or(usize::MAX);
                    let block = MtfBlockHeader::parse(hdr_slice, 0).map_err(|err| match err {
                        BakError::InvalidMtf { detail, .. } => BakError::InvalidMtf {
                            offset: block_start_usize,
                            detail,
                        },
                        other => other,
                    })?;
                    if matches!(hdr_len_ready, FixedSlice::Carry) {
                        self.carry.clear();
                    }

                    let hdr_u64 =
                        u64::try_from(MTF_DBLK_HEADER_SIZE).map_err(|_| BakError::Overflow {
                            context: "mtf_dblk_hdr_u64",
                        })?;
                    self.global_offset =
                        self.global_offset
                            .checked_add(hdr_u64)
                            .ok_or(BakError::Overflow {
                                context: "mtf_dblk_advance",
                            })?;

                    if &block.tag == b"SFMB" {
                        let advance = if block.offset_to_first_stream == 0 {
                            DEFAULT_SFMB_SIZE
                        } else {
                            usize::from(block.offset_to_first_stream)
                        };
                        if advance < MTF_DBLK_HEADER_SIZE {
                            return Err(BakError::InvalidMtf {
                                offset: block_start_usize,
                                detail: "SFMB advance length smaller than DBLK header",
                            });
                        }
                        let skip = u64::try_from(advance - MTF_DBLK_HEADER_SIZE).map_err(|_| {
                            BakError::Overflow {
                                context: "mtf_sfmb_skip",
                            }
                        })?;
                        // Verify total advance does not overflow u64.
                        let _ = self
                            .global_offset
                            .checked_add(skip)
                            .ok_or(BakError::Overflow {
                                context: "mtf_sfmb_next",
                            })?;
                        self.state = if skip == 0 {
                            ParserState::ExpectDblk
                        } else {
                            ParserState::SkipBytes {
                                remaining: skip,
                                context: "mtf_sfmb_block",
                                start_offset: block_start,
                                needed: advance,
                                next: AfterSkip::ExpectDblk,
                            }
                        };
                    } else {
                        let first_stream = usize::from(block.offset_to_first_stream);
                        if first_stream < MTF_DBLK_HEADER_SIZE {
                            return Err(BakError::InvalidMtf {
                                offset: block_start_usize,
                                detail: "offset_to_first_stream is smaller than 52-byte DBLK header",
                            });
                        }
                        self.streams_visited = 0;
                        let skip =
                            u64::try_from(first_stream - MTF_DBLK_HEADER_SIZE).map_err(|_| {
                                BakError::Overflow {
                                    context: "mtf_first_stream_skip",
                                }
                            })?;
                        let _ = self
                            .global_offset
                            .checked_add(skip)
                            .ok_or(BakError::Overflow {
                                context: "mtf_first_stream_offset",
                            })?;
                        self.state = if skip == 0 {
                            ParserState::ExpectStream
                        } else {
                            ParserState::SkipBytes {
                                remaining: skip,
                                context: "mtf_first_stream",
                                start_offset: block_start,
                                needed: first_stream,
                                next: AfterSkip::ExpectStream,
                            }
                        };
                    }
                }
                ParserState::ExpectStream => {
                    let Some(hdr_len_ready) = Self::collect_fixed(
                        chunk,
                        &mut pos,
                        &mut self.carry,
                        MTF_STREAM_HEADER_SIZE,
                    ) else {
                        break;
                    };
                    let hdr_slice = match hdr_len_ready {
                        FixedSlice::Direct(start) => chunk
                            .get(start..start + MTF_STREAM_HEADER_SIZE)
                            .ok_or(BakError::Overflow {
                                context: "mtf_stream_direct_slice",
                            })?,
                        FixedSlice::Carry => self.carry.as_slice(),
                    };

                    self.streams_visited += 1;
                    if self.streams_visited > MAX_STREAMS_PER_BLOCK {
                        return Err(BakError::DecompressionBomb {
                            context: "mtf_streams_per_block",
                            actual: self.streams_visited,
                            limit: MAX_STREAMS_PER_BLOCK,
                        });
                    }

                    let stream_start = self.global_offset;
                    let stream_start_usize = usize::try_from(stream_start).unwrap_or(usize::MAX);
                    let stream = MtfStreamHeader::parse(hdr_slice, 0).map_err(|err| match err {
                        BakError::InvalidMtf { detail, .. } => BakError::InvalidMtf {
                            offset: stream_start_usize,
                            detail,
                        },
                        other => other,
                    })?;
                    if matches!(hdr_len_ready, FixedSlice::Carry) {
                        self.carry.clear();
                    }

                    if stream.encryption_algorithm != 0 {
                        return Err(BakError::UnsupportedFeature {
                            detail: "encrypted MTF backup streams are not supported in P0",
                        });
                    }
                    if stream.compression_algorithm != 0 {
                        return Err(BakError::UnsupportedFeature {
                            detail: "MTF-level stream compression is not supported in P0",
                        });
                    }

                    let data_len_usize =
                        usize::try_from(stream.length).map_err(|_| BakError::Overflow {
                            context: "mtf_stream_len",
                        })?;
                    let hdr_u64 =
                        u64::try_from(MTF_STREAM_HEADER_SIZE).map_err(|_| BakError::Overflow {
                            context: "mtf_stream_hdr_u64",
                        })?;
                    let data_start =
                        stream_start
                            .checked_add(hdr_u64)
                            .ok_or(BakError::Overflow {
                                context: "mtf_stream_data_start",
                            })?;
                    let data_end =
                        data_start
                            .checked_add(stream.length)
                            .ok_or(BakError::Overflow {
                                context: "mtf_stream_data_end",
                            })?;
                    let aligned_next = align_up_4_u64(data_end)?;
                    if aligned_next <= stream_start {
                        return Err(BakError::InvalidMtf {
                            offset: stream_start_usize,
                            detail: "MTF stream offset failed to advance",
                        });
                    }
                    let pad_after = aligned_next.saturating_sub(data_end);
                    self.global_offset = data_start;

                    let after_align = if &stream.tag == b"SPAD" {
                        AfterAlign::ExpectDblk
                    } else {
                        AfterAlign::ExpectStream
                    };

                    let page_size_u64 =
                        u64::try_from(PAGE_SIZE).map_err(|_| BakError::Overflow {
                            context: "mtf_page_size_u64",
                        })?;

                    if &stream.tag == b"MQDA" && stream.length >= page_size_u64 {
                        let prefix = stream.length % page_size_u64;
                        let pages_remaining = stream.length / page_size_u64;
                        if prefix > 0 {
                            self.state = ParserState::SkipBytes {
                                remaining: prefix,
                                context: "mtf_stream_payload",
                                start_offset: data_start,
                                needed: data_len_usize,
                                next: AfterSkip::ReadMqdaPages {
                                    pages_remaining,
                                    pad_after,
                                    stream_data_start: data_start,
                                    stream_data_len: data_len_usize,
                                },
                            };
                        } else {
                            self.state = ParserState::ReadMqdaPages {
                                pages_remaining,
                                pad_after,
                                stream_data_start: data_start,
                                stream_data_len: data_len_usize,
                            };
                        }
                    } else if stream.length > 0 {
                        self.state = ParserState::SkipBytes {
                            remaining: stream.length,
                            context: "mtf_stream_payload",
                            start_offset: data_start,
                            needed: data_len_usize,
                            next: AfterSkip::SkipAlignPad {
                                remaining: pad_after,
                                next: after_align,
                            },
                        };
                    } else if pad_after > 0 {
                        self.state = ParserState::SkipAlignPad {
                            remaining: pad_after,
                            next: after_align,
                        };
                    } else {
                        self.state = Self::state_after_align(after_align);
                    }
                }
                ParserState::SkipBytes {
                    mut remaining,
                    context,
                    start_offset,
                    needed,
                    next,
                } => {
                    let avail = u64::try_from(chunk.len().saturating_sub(pos)).map_err(|_| {
                        BakError::Overflow {
                            context: "mtf_skip_avail",
                        }
                    })?;
                    let take = remaining.min(avail);
                    let take_usize = usize::try_from(take).map_err(|_| BakError::Overflow {
                        context: "mtf_skip_take",
                    })?;
                    pos = pos.checked_add(take_usize).ok_or(BakError::Overflow {
                        context: "mtf_skip_pos",
                    })?;
                    self.global_offset =
                        self.global_offset
                            .checked_add(take)
                            .ok_or(BakError::Overflow {
                                context: "mtf_skip_global_off",
                            })?;
                    remaining -= take;

                    if remaining > 0 {
                        self.state = ParserState::SkipBytes {
                            remaining,
                            context,
                            start_offset,
                            needed,
                            next,
                        };
                        break;
                    }
                    self.state = match next {
                        AfterSkip::ExpectDblk => ParserState::ExpectDblk,
                        AfterSkip::ExpectStream => ParserState::ExpectStream,
                        AfterSkip::ReadMqdaPages {
                            pages_remaining,
                            pad_after,
                            stream_data_start,
                            stream_data_len,
                        } => ParserState::ReadMqdaPages {
                            pages_remaining,
                            pad_after,
                            stream_data_start,
                            stream_data_len,
                        },
                        AfterSkip::SkipAlignPad {
                            remaining: pad,
                            next: after_align,
                        } => {
                            if pad > 0 {
                                ParserState::SkipAlignPad {
                                    remaining: pad,
                                    next: after_align,
                                }
                            } else {
                                Self::state_after_align(after_align)
                            }
                        }
                    };
                }
                ParserState::ReadMqdaPages {
                    mut pages_remaining,
                    pad_after,
                    stream_data_start,
                    stream_data_len,
                } => {
                    let page_size_u64 =
                        u64::try_from(PAGE_SIZE).map_err(|_| BakError::Overflow {
                            context: "mtf_page_size_u64",
                        })?;

                    while pages_remaining > 0 && pos < chunk.len() {
                        if self.carry.is_empty() && chunk.len().saturating_sub(pos) >= PAGE_SIZE {
                            let end = pos.checked_add(PAGE_SIZE).ok_or(BakError::Overflow {
                                context: "mtf_page_direct_end",
                            })?;
                            let page = chunk.get(pos..end).ok_or(BakError::Overflow {
                                context: "mtf_page_direct_slice",
                            })?;
                            let page_off = self.global_offset;
                            pos = end;
                            self.global_offset = self
                                .global_offset
                                .checked_add(page_size_u64)
                                .ok_or(BakError::Overflow {
                                    context: "mtf_page_global_off",
                                })?;
                            pages_remaining -= 1;

                            if on_page(page_off, page)?.is_break() {
                                self.state = ParserState::Stopped;
                                return Ok(ControlFlow::Break(()));
                            }
                        } else {
                            let need = PAGE_SIZE.saturating_sub(self.carry.len());
                            let avail = chunk.len().saturating_sub(pos);
                            let take = need.min(avail);
                            let end = pos.checked_add(take).ok_or(BakError::Overflow {
                                context: "mtf_page_carry_end",
                            })?;
                            let slice = chunk.get(pos..end).ok_or(BakError::Overflow {
                                context: "mtf_page_carry_slice",
                            })?;
                            self.carry.extend_from_slice(slice);
                            pos = end;

                            if self.carry.len() < PAGE_SIZE {
                                break;
                            }

                            let page_off = self.global_offset;
                            self.global_offset = self
                                .global_offset
                                .checked_add(page_size_u64)
                                .ok_or(BakError::Overflow {
                                    context: "mtf_page_carry_global_off",
                                })?;
                            pages_remaining -= 1;

                            let cf = on_page(page_off, self.carry.as_slice())?;
                            self.carry.clear();
                            if cf.is_break() {
                                self.state = ParserState::Stopped;
                                return Ok(ControlFlow::Break(()));
                            }
                        }
                    }

                    if pages_remaining > 0 {
                        self.state = ParserState::ReadMqdaPages {
                            pages_remaining,
                            pad_after,
                            stream_data_start,
                            stream_data_len,
                        };
                        break;
                    }
                    self.state = if pad_after > 0 {
                        ParserState::SkipAlignPad {
                            remaining: pad_after,
                            next: AfterAlign::ExpectStream,
                        }
                    } else {
                        ParserState::ExpectStream
                    };
                }
                ParserState::SkipAlignPad {
                    mut remaining,
                    next,
                } => {
                    let avail = u64::try_from(chunk.len().saturating_sub(pos)).map_err(|_| {
                        BakError::Overflow {
                            context: "mtf_align_avail",
                        }
                    })?;
                    let take = remaining.min(avail);
                    let take_usize = usize::try_from(take).map_err(|_| BakError::Overflow {
                        context: "mtf_align_take",
                    })?;
                    pos = pos.checked_add(take_usize).ok_or(BakError::Overflow {
                        context: "mtf_align_pos",
                    })?;
                    self.global_offset =
                        self.global_offset
                            .checked_add(take)
                            .ok_or(BakError::Overflow {
                                context: "mtf_align_global_off",
                            })?;
                    remaining -= take;

                    if remaining > 0 {
                        self.state = ParserState::SkipAlignPad { remaining, next };
                        break;
                    }
                    self.state = Self::state_after_align(next);
                }
            }
        }

        Ok(ControlFlow::Continue(()))
    }

    /// Finalize the MTF stream at EOF, validating that no incomplete DBLK, STREAM header, or
    /// stream payload was truncated.
    ///
    /// # Errors
    /// Returns [`BakError::UnexpectedEof`] if the stream ended mid-structure (excluding trailing
    /// all-zero DBLK padding smaller than 52 bytes or 4-byte stream alignment padding at EOF).
    pub fn finish(self) -> BakResult<()> {
        let off_usize = usize::try_from(self.global_offset).unwrap_or(usize::MAX);
        match self.state {
            ParserState::Stopped | ParserState::SkipAlignPad { .. } => Ok(()),
            ParserState::ExpectDblk => {
                if self.carry.is_empty() || self.carry.iter().all(|&b| b == 0) {
                    Ok(())
                } else {
                    Err(BakError::UnexpectedEof {
                        context: "mtf_dblk",
                        offset: off_usize,
                        needed: MTF_DBLK_HEADER_SIZE,
                    })
                }
            }
            ParserState::ExpectStream => {
                if self.carry.is_empty() {
                    Ok(())
                } else {
                    Err(BakError::UnexpectedEof {
                        context: "mtf_stream_header",
                        offset: off_usize,
                        needed: MTF_STREAM_HEADER_SIZE,
                    })
                }
            }
            ParserState::SkipBytes {
                context,
                start_offset,
                needed,
                ..
            } => Err(BakError::UnexpectedEof {
                context,
                offset: usize::try_from(start_offset).unwrap_or(usize::MAX),
                needed,
            }),
            ParserState::ReadMqdaPages {
                stream_data_start,
                stream_data_len,
                ..
            } => Err(BakError::UnexpectedEof {
                context: "mtf_stream_payload",
                offset: usize::try_from(stream_data_start).unwrap_or(usize::MAX),
                needed: stream_data_len,
            }),
        }
    }

    fn state_after_align(next: AfterAlign) -> ParserState {
        match next {
            AfterAlign::ExpectDblk => ParserState::ExpectDblk,
            AfterAlign::ExpectStream => ParserState::ExpectStream,
        }
    }

    /// Collect `target_len` bytes from `chunk[*pos..]` (either zero-copy directly when `carry` is
    /// empty and enough bytes are available, or buffered into `carry`). Returns `None` if more
    /// input bytes are needed.
    fn collect_fixed(
        chunk: &[u8],
        pos: &mut usize,
        carry: &mut Vec<u8>,
        target_len: usize,
    ) -> Option<FixedSlice> {
        let avail = chunk.len().saturating_sub(*pos);
        if carry.is_empty() && avail >= target_len {
            let start = *pos;
            *pos = pos.saturating_add(target_len);
            return Some(FixedSlice::Direct(start));
        }
        let need = target_len.saturating_sub(carry.len());
        let take = need.min(avail);
        if let Some(slice) = chunk.get(*pos..pos.saturating_add(take)) {
            carry.extend_from_slice(slice);
        }
        *pos = pos.saturating_add(take);
        (carry.len() >= target_len).then_some(FixedSlice::Carry)
    }
}

#[derive(Debug, Clone, Copy)]
enum FixedSlice {
    Direct(usize),
    Carry,
}

#[inline]
fn align_up_4_u64(value: u64) -> BakResult<u64> {
    value
        .checked_add(3)
        .map(|v| v & !3)
        .ok_or(BakError::Overflow {
            context: "mtf_align_up_4",
        })
}

#[inline]
fn align_up_4(value: usize) -> BakResult<usize> {
    value
        .checked_add(3)
        .map(|v| v & !3)
        .ok_or(BakError::Overflow {
            context: "mtf_align_up_4",
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn craft_mtf_with_one_page(page: &[u8; PAGE_SIZE]) -> Vec<u8> {
        let mut buf = Vec::new();

        // DBLK: MSDA (60 bytes header -> first_stream_off = 60)
        let mut dblk = vec![0u8; 60];
        dblk[0..4].copy_from_slice(b"MSDA");
        dblk[8..10].copy_from_slice(&60u16.to_le_bytes());
        buf.extend_from_slice(&dblk);

        // STREAM: MQDA with 2-byte alignment prefix + 8192-byte page (total len = 8194).
        let mut mqda_hdr = [0u8; MTF_STREAM_HEADER_SIZE];
        mqda_hdr[0..4].copy_from_slice(b"MQDA");
        mqda_hdr[8..16].copy_from_slice(&((PAGE_SIZE + 2) as u64).to_le_bytes());
        buf.extend_from_slice(&mqda_hdr);
        buf.extend_from_slice(&[0u8; 2]);
        buf.extend_from_slice(page);
        // 60 + 22 + 8194 = 8276 (already 4-byte aligned).

        // STREAM: SPAD (len = 0)
        let mut spad_hdr = [0u8; MTF_STREAM_HEADER_SIZE];
        spad_hdr[0..4].copy_from_slice(b"SPAD");
        buf.extend_from_slice(&spad_hdr);
        // Pad to 4-byte alignment (22 -> 24)
        buf.extend_from_slice(&[0u8; 2]);

        buf
    }

    #[test]
    fn extracts_page_from_synthetic_mtf_mqda_stream() {
        let mut page = [0u8; PAGE_SIZE];
        page[0] = 1;
        page[1] = 1;
        page[32..36].copy_from_slice(&42i32.to_le_bytes());
        page[36..38].copy_from_slice(&1i16.to_le_bytes());

        let mtf = craft_mtf_with_one_page(&page);
        let pages = extract_mqda_pages(&mtf).expect("extract pages");
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0], page.as_slice());
    }

    #[test]
    fn rejects_invalid_dblk_and_truncated_stream() {
        let bad = vec![0xffu8; 128];
        assert!(matches!(
            extract_mqda_pages(&bad),
            Err(BakError::InvalidMtf { .. })
        ));

        let mut trunc = vec![0u8; 100];
        trunc[0..4].copy_from_slice(b"MSDA");
        trunc[8..10].copy_from_slice(&60u16.to_le_bytes());
        trunc[60..64].copy_from_slice(b"MQDA");
        trunc[68..76].copy_from_slice(&99_999u64.to_le_bytes());
        assert!(matches!(
            extract_mqda_pages(&trunc),
            Err(BakError::UnexpectedEof { .. })
        ));
    }

    #[test]
    fn rejects_zero_first_stream_offset_and_encrypted_stream() {
        let mut zero_off = vec![0u8; 64];
        zero_off[0..4].copy_from_slice(b"TAPE");
        assert!(matches!(
            extract_mqda_pages(&zero_off),
            Err(BakError::InvalidMtf { .. })
        ));

        let mut enc = vec![0u8; 128];
        enc[0..4].copy_from_slice(b"MSDA");
        enc[8..10].copy_from_slice(&60u16.to_le_bytes());
        enc[60..64].copy_from_slice(b"MQDA");
        enc[76..78].copy_from_slice(&1u16.to_le_bytes()); // encryption_algorithm = 1
        assert!(matches!(
            extract_mqda_pages(&enc),
            Err(BakError::UnsupportedFeature { .. })
        ));
    }

    #[test]
    fn control_flow_break_stops_visiting_immediately() {
        let mut page1 = [0u8; PAGE_SIZE];
        page1[0] = 1;
        page1[32..36].copy_from_slice(&1i32.to_le_bytes());

        // Append corrupt non-ASCII trailing DBLK bytes right after the first block.
        // Without immediate ControlFlow::Break, visiting the next DBLK would fail with InvalidMtf.
        let mut mtf = craft_mtf_with_one_page(&page1);
        mtf.extend_from_slice(&[0xffu8; 64]);

        let mut visited = 0usize;
        iter_mqda_pages_with_offsets(&mtf, |_off, page| {
            visited += 1;
            assert_eq!(page, page1.as_slice());
            Ok(ControlFlow::Break(()))
        })
        .expect("break must terminate before trailing corrupt DBLK");
        assert_eq!(visited, 1);
    }

    #[test]
    fn stream_parser_matches_slice_iterator_across_arbitrary_split_boundaries() {
        let mut mtf = Vec::new();

        // TAPE DBLK + SPAD
        let mut tape = vec![0u8; 60];
        tape[0..4].copy_from_slice(b"TAPE");
        tape[8..10].copy_from_slice(&60u16.to_le_bytes());
        mtf.extend_from_slice(&tape);
        let mut spad = [0u8; MTF_STREAM_HEADER_SIZE];
        spad[0..4].copy_from_slice(b"SPAD");
        mtf.extend_from_slice(&spad);
        mtf.extend_from_slice(&[0u8; 2]);

        // 4 KiB SFMB DBLK
        let mut sfmb = vec![0u8; 4096];
        sfmb[0..4].copy_from_slice(b"SFMB");
        mtf.extend_from_slice(&sfmb);

        // First MSDA + MQDA with 2-byte prefix and 3 distinct pages
        let mut dblk1 = vec![0u8; 60];
        dblk1[0..4].copy_from_slice(b"MSDA");
        dblk1[8..10].copy_from_slice(&60u16.to_le_bytes());
        mtf.extend_from_slice(&dblk1);

        let mut mqda1 = [0u8; MTF_STREAM_HEADER_SIZE];
        mqda1[0..4].copy_from_slice(b"MQDA");
        mqda1[8..16].copy_from_slice(&((3 * PAGE_SIZE + 2) as u64).to_le_bytes());
        mtf.extend_from_slice(&mqda1);
        mtf.extend_from_slice(&[0xEEu8; 2]);
        for i in 1u8..=3u8 {
            let mut page = [i; PAGE_SIZE];
            page[0] = 1;
            page[32..36].copy_from_slice(&i32::from(i).to_le_bytes());
            mtf.extend_from_slice(&page);
        }
        mtf.extend_from_slice(&spad);
        mtf.extend_from_slice(&[0u8; 2]);

        // Second MSDA + MQDA with 0-byte prefix and 2 distinct pages
        mtf.extend_from_slice(&dblk1);
        let mut mqda2 = [0u8; MTF_STREAM_HEADER_SIZE];
        mqda2[0..4].copy_from_slice(b"MQDA");
        mqda2[8..16].copy_from_slice(&((2 * PAGE_SIZE) as u64).to_le_bytes());
        mtf.extend_from_slice(&mqda2);
        for i in 4u8..=5u8 {
            let mut page = [i; PAGE_SIZE];
            page[0] = 1;
            page[32..36].copy_from_slice(&i32::from(i).to_le_bytes());
            mtf.extend_from_slice(&page);
        }
        // Align 22 + 2*8192 = 16406 -> +2 pad bytes to 4-byte boundary.
        mtf.extend_from_slice(&[0u8; 2]);
        mtf.extend_from_slice(&spad);
        mtf.extend_from_slice(&[0u8; 2]);

        let mut expected: Vec<(u64, Vec<u8>)> = Vec::new();
        iter_mqda_pages_with_offsets(&mtf, |off, page| {
            expected.push((off, page.to_vec()));
            Ok(ControlFlow::Continue(()))
        })
        .expect("slice iterator");
        assert_eq!(expected.len(), 5);

        for chunk_size in [1usize, 7, 21, 51, 52, 53, 1024, 4096, 8192, 65_536] {
            let mut parser = MtfStreamParser::new();
            let mut got: Vec<(u64, Vec<u8>)> = Vec::new();
            for chunk in mtf.chunks(chunk_size) {
                let cf = parser
                    .push(chunk, &mut |off, page| {
                        got.push((off, page.to_vec()));
                        Ok(ControlFlow::Continue(()))
                    })
                    .unwrap_or_else(|e| panic!("push failed for chunk_size={chunk_size}: {e:?}"));
                assert!(cf.is_continue());
            }
            parser
                .finish()
                .unwrap_or_else(|e| panic!("finish failed for chunk_size={chunk_size}: {e:?}"));
            assert_eq!(
                got, expected,
                "mismatch between MtfStreamParser and slice iterator at chunk_size={chunk_size}"
            );
        }

        // Truncated mid-MQDA page must fail on finish().
        let mut trunc_parser = MtfStreamParser::new();
        let trunc_len = mtf.len() - 4096;
        let _ = trunc_parser
            .push(&mtf[..trunc_len], &mut |_off, _page| {
                Ok(ControlFlow::Continue(()))
            })
            .expect("push truncated prefix");
        assert!(matches!(
            trunc_parser.finish(),
            Err(BakError::UnexpectedEof { .. })
        ));
    }
}
