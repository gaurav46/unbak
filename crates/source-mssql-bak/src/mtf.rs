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
pub fn extract_mqda_pages(mtf_bytes: &[u8]) -> BakResult<Vec<&[u8]>> {
    let mut pages = Vec::new();
    iter_mqda_pages(mtf_bytes, |page| {
        pages.push(page);
        Ok(())
    })?;
    Ok(pages)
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
}
