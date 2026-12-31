//! Clean-room 8 KiB SQL Server database page header and reverse slot-array parser.
//!
//! Reference: Microsoft SQL Server Storage Engine documentation ("Pages and Extents Architecture
//! Guide") and clean-room analysis in `docs/formats/mssql-page-record.md`.

use crate::error::{BakError, BakResult};
use crate::le::{read_i16_le, read_i32_le, read_u16_le, read_u32_le};

/// Fixed size of a SQL Server database page in bytes (8 KiB).
pub const PAGE_SIZE: usize = 8192;

/// Fixed size of the SQL Server page header (`m_headerVersion` .. end of header) in bytes.
pub const PAGE_HEADER_SIZE: usize = 96;

/// `m_headerVersion` of every formatted page (header offset `0`).
pub const PAGE_HEADER_VERSION: u8 = 1;

/// Hard upper bound on slot entries per 8 KiB page (`(8192 - 96) / 2 = 4048`).
pub const MAX_SLOTS_PER_PAGE: usize = (PAGE_SIZE - PAGE_HEADER_SIZE) / 2;

/// SQL Server page type (`m_type` at header offset `1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PageType {
    /// Table/clustered-index data page (`1`).
    Data,
    /// B-tree index page (`2`).
    Index,
    /// LOB mixed page (`3`).
    TextMix,
    /// LOB tree page (`4`).
    TextTree,
    /// Sort page (`7`).
    Sort,
    /// Global Allocation Map (`8`).
    Gam,
    /// Shared Global Allocation Map (`9`).
    Sgam,
    /// Index Allocation Map (`10`).
    Iam,
    /// Page Free Space (`11`).
    Pfs,
    /// Database boot page (`13`, located at `(1:9)`).
    Boot,
    /// File header page (`15`, located at `(file_id:0)`).
    FileHeader,
    /// Differential Changed Map (`16`).
    DiffMap,
    /// Bulk Changed Map / Minimally Logged Map (`17`).
    MlMap,
    /// Any other page type value.
    Unknown(u8),
}

impl From<u8> for PageType {
    fn from(raw: u8) -> Self {
        match raw {
            1 => Self::Data,
            2 => Self::Index,
            3 => Self::TextMix,
            4 => Self::TextTree,
            7 => Self::Sort,
            8 => Self::Gam,
            9 => Self::Sgam,
            10 => Self::Iam,
            11 => Self::Pfs,
            13 => Self::Boot,
            15 => Self::FileHeader,
            16 => Self::DiffMap,
            17 => Self::MlMap,
            other => Self::Unknown(other),
        }
    }
}

/// 10-byte Log Sequence Number (`m_lsn`) embedded in a SQL Server [`PageHeader`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PageLsn {
    /// Virtual Log File sequence number (`+40..44`).
    pub vlf_seq: u32,
    /// Log block offset (`+44..48`).
    pub block_offset: u32,
    /// Slot number within the log block (`+48..50`).
    pub slot_number: u16,
}

impl PageLsn {
    /// All-zero LSN (`00000000:00000000:0000`), used on uninitialized pages.
    pub const ZERO: Self = Self {
        vlf_seq: 0,
        block_offset: 0,
        slot_number: 0,
    };

    /// Returns `true` if all three LSN components are zero.
    #[must_use]
    pub const fn is_zero(self) -> bool {
        self.vlf_seq == 0 && self.block_offset == 0 && self.slot_number == 0
    }
}

impl std::fmt::Display for PageLsn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{:08x}:{:08x}:{:04x}",
            self.vlf_seq, self.block_offset, self.slot_number
        )
    }
}

/// Parsed 96-byte SQL Server database page header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PageHeader {
    /// Header format version (`m_headerVersion`, offset `0`; always `1` on modern SQL Server).
    pub header_version: u8,
    /// Page type (`m_type`, offset `1`).
    pub page_type: PageType,
    /// Type-specific flag bits (`m_typeFlagBits`, offset `2`).
    pub type_flag_bits: u8,
    /// B-tree level (`m_level`, offset `3`; `0` for leaf data pages).
    pub level: u8,
    /// Page flag bits (`m_flagBits`, offset `4`).
    pub flag_bits: u16,
    /// Allocation-unit index identifier (`m_indexId`, offset `6`).
    pub index_id: u16,
    /// Previous page id in doubly linked leaf chain (`m_prevPage.pageId`, offset `8`).
    pub prev_page_id: i32,
    /// Previous page file id (`m_prevPage.fileId`, offset `12`).
    pub prev_file_id: i16,
    /// Minimum fixed record length (`pminlen`, offset `14`).
    pub pminlen: u16,
    /// Next page id in doubly linked leaf chain (`m_nextPage.pageId`, offset `16`).
    pub next_page_id: i32,
    /// Next page file id (`m_nextPage.fileId`, offset `20`).
    pub next_file_id: i16,
    /// Number of entries in the reverse slot array (`m_slotCnt`, offset `22`).
    pub slot_count: u16,
    /// Allocation-unit object identifier (`m_objId`, offset `24`).
    pub obj_id: i32,
    /// Free byte count on the page (`m_freeCnt`, offset `28`).
    pub free_cnt: u16,
    /// Byte offset to start of contiguous free space (`m_freeData`, offset `30`).
    pub free_data: u16,
    /// This page's page number (`m_pageId.pageId`, offset `32`).
    pub page_id: i32,
    /// This page's database file id (`m_pageId.fileId`, offset `36`).
    pub file_id: i16,
    /// Log Sequence Number of the last modification to this page (`m_lsn`, offset `40..50`).
    pub lsn: PageLsn,
}

impl PageHeader {
    /// Compute the 64-bit SQL Server `allocation_unit_id` from `(m_indexId, m_objId)`:
    /// `((u64::from(index_id)) << 48) | ((u64::from(obj_id_bits)) << 16)`.
    #[must_use]
    pub fn allocation_unit_id(&self) -> u64 {
        let obj_bits = u32::from_ne_bytes(self.obj_id.to_ne_bytes());
        (u64::from(self.index_id) << 48) | (u64::from(obj_bits) << 16)
    }
}

/// Returns `true` if the 96-byte page header is completely zeroed (unallocated page slot).
#[must_use]
pub fn is_zeroed_page(page: &[u8]) -> bool {
    page.get(0..PAGE_HEADER_SIZE)
        .is_some_and(|hdr| hdr.iter().all(|&b| b == 0))
}

/// Returns `true` if the page carries the header version SQL Server writes when formatting a page.
///
/// Backups copy whole extents, so a page that was never formatted holds leftover disk contents.
/// Only its page id is reliable: the backup stamps it at the usual offset.
#[must_use]
pub fn has_formatted_header(page: &[u8]) -> bool {
    page.first() == Some(&PAGE_HEADER_VERSION)
}

/// Parse the 96-byte [`PageHeader`] from an 8 KiB SQL Server page buffer.
///
/// # Errors
/// Returns [`BakError::InvalidPage`] if `page.len() != PAGE_SIZE` or `m_slotCnt` exceeds the
/// space available after the 96-byte header.
pub fn parse_page_header(page: &[u8]) -> BakResult<PageHeader> {
    if page.len() != PAGE_SIZE {
        return Err(BakError::InvalidPage {
            file_id: 0,
            page_id: 0,
            detail: "page slice is not exactly 8192 bytes",
        });
    }

    let hdr_err = || BakError::InvalidPage {
        file_id: 0,
        page_id: 0,
        detail: "missing 96-byte page header",
    };
    let hdr = page.get(0..PAGE_HEADER_SIZE).ok_or_else(hdr_err)?;

    let header_version = hdr[0];
    let page_type = PageType::from(hdr[1]);
    let type_flag_bits = hdr[2];
    let level = hdr[3];
    let flag_bits = read_u16_le(hdr, 4).ok_or_else(hdr_err)?;
    let index_id = read_u16_le(hdr, 6).ok_or_else(hdr_err)?;
    let prev_page_id = read_i32_le(hdr, 8).ok_or_else(hdr_err)?;
    let prev_file_id = read_i16_le(hdr, 12).ok_or_else(hdr_err)?;
    let pminlen = read_u16_le(hdr, 14).ok_or_else(hdr_err)?;
    let next_page_id = read_i32_le(hdr, 16).ok_or_else(hdr_err)?;
    let next_file_id = read_i16_le(hdr, 20).ok_or_else(hdr_err)?;
    let slot_count = read_u16_le(hdr, 22).ok_or_else(hdr_err)?;
    let obj_id = read_i32_le(hdr, 24).ok_or_else(hdr_err)?;
    let free_cnt = read_u16_le(hdr, 28).ok_or_else(hdr_err)?;
    let free_data = read_u16_le(hdr, 30).ok_or_else(hdr_err)?;
    let page_id = read_i32_le(hdr, 32).ok_or_else(hdr_err)?;
    let file_id = read_i16_le(hdr, 36).ok_or_else(hdr_err)?;
    let lsn = PageLsn {
        vlf_seq: read_u32_le(hdr, 40).ok_or_else(hdr_err)?,
        block_offset: read_u32_le(hdr, 44).ok_or_else(hdr_err)?,
        slot_number: read_u16_le(hdr, 48).ok_or_else(hdr_err)?,
    };

    if usize::from(slot_count) > MAX_SLOTS_PER_PAGE {
        return Err(BakError::InvalidPage {
            file_id,
            page_id,
            detail: "slot count exceeds maximum possible slots in an 8192-byte page",
        });
    }

    Ok(PageHeader {
        header_version,
        page_type,
        type_flag_bits,
        level,
        flag_bits,
        index_id,
        prev_page_id,
        prev_file_id,
        pminlen,
        next_page_id,
        next_file_id,
        slot_count,
        obj_id,
        free_cnt,
        free_data,
        page_id,
        file_id,
        lsn,
    })
}

/// Zero-copy view of a validated 8 KiB SQL Server page with checked reverse-slot access.
#[derive(Debug, Clone, Copy)]
pub struct Page<'a> {
    bytes: &'a [u8],
    header: PageHeader,
    slot_array_start: usize,
}

impl<'a> Page<'a> {
    /// Parse and validate an 8 KiB SQL Server page.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if the page size, header slot count, or slot array
    /// (such as duplicate non-zero slot offsets) is invalid.
    pub fn parse(bytes: &'a [u8]) -> BakResult<Self> {
        let header = parse_page_header(bytes)?;
        let slot_bytes =
            usize::from(header.slot_count)
                .checked_mul(2)
                .ok_or(BakError::Overflow {
                    context: "page_slot_array_bytes",
                })?;
        let slot_array_start = PAGE_SIZE
            .checked_sub(slot_bytes)
            .ok_or(BakError::InvalidPage {
                file_id: header.file_id,
                page_id: header.page_id,
                detail: "slot array underflows page size",
            })?;
        if slot_array_start < PAGE_HEADER_SIZE {
            return Err(BakError::InvalidPage {
                file_id: header.file_id,
                page_id: header.page_id,
                detail: "slot array overlaps 96-byte page header",
            });
        }
        validate_unique_slot_offsets(bytes, &header)?;
        Ok(Self {
            bytes,
            header,
            slot_array_start,
        })
    }

    /// Borrow the parsed 96-byte [`PageHeader`].
    #[must_use]
    pub fn header(&self) -> &PageHeader {
        &self.header
    }

    /// Borrow the raw 8192-byte page slice.
    #[must_use]
    pub fn raw(&self) -> &'a [u8] {
        self.bytes
    }

    /// Read the raw 2-byte slot offset for `slot` (`0..self.header.slot_count`) from the reverse
    /// slot array at the end of the page.
    ///
    /// Returns `Ok(None)` when the slot offset is `0` (unused/deleted slot).
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if `slot >= slot_count` or the non-zero offset falls
    /// outside `[96..slot_array_start)`.
    pub fn slot_offset(&self, slot: u16) -> BakResult<Option<usize>> {
        if slot >= self.header.slot_count {
            return Err(BakError::InvalidPage {
                file_id: self.header.file_id,
                page_id: self.header.page_id,
                detail: "slot index out of bounds",
            });
        }

        let rev_delta = (usize::from(slot) + 1)
            .checked_mul(2)
            .ok_or(BakError::Overflow {
                context: "page_slot_rev_delta",
            })?;
        let entry_pos = PAGE_SIZE
            .checked_sub(rev_delta)
            .ok_or(BakError::InvalidPage {
                file_id: self.header.file_id,
                page_id: self.header.page_id,
                detail: "slot entry offset underflow",
            })?;
        let offset = usize::from(read_u16_le(self.bytes, entry_pos).ok_or(
            BakError::InvalidPage {
                file_id: self.header.file_id,
                page_id: self.header.page_id,
                detail: "slot entry out of page bounds",
            },
        )?);

        if offset == 0 {
            return Ok(None);
        }
        if offset < PAGE_HEADER_SIZE || offset >= self.slot_array_start {
            return Err(BakError::InvalidPage {
                file_id: self.header.file_id,
                page_id: self.header.page_id,
                detail: "slot offset falls outside valid record area [96..slot_array_start)",
            });
        }

        Ok(Some(offset))
    }

    /// Return the bounded record slice starting at `slot`'s offset and ending at the next higher
    /// valid slot offset on this page (or the start of the reverse slot array if no higher slot
    /// exists), preventing any record parser from reading into another slot's record or slot-array
    /// metadata.
    ///
    /// Returns `Ok(None)` if the slot is unused (`offset == 0`).
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] on out-of-range slot index or invalid offset.
    pub fn record_slice(&self, slot: u16) -> BakResult<Option<&'a [u8]>> {
        let Some(offset) = self.slot_offset(slot)? else {
            return Ok(None);
        };
        let end = self.next_slot_end(offset)?;
        let slice = self.bytes.get(offset..end).ok_or(BakError::InvalidPage {
            file_id: self.header.file_id,
            page_id: self.header.page_id,
            detail: "record slice out of page bounds",
        })?;
        Ok(Some(slice))
    }

    fn next_slot_end(&self, offset: usize) -> BakResult<usize> {
        let mut end = self.slot_array_start;
        for other_slot in 0..usize::from(self.header.slot_count) {
            let rev_delta = other_slot
                .checked_add(1)
                .and_then(|v| v.checked_mul(2))
                .ok_or(BakError::Overflow {
                    context: "page_slot_rev_delta",
                })?;
            let entry_pos = PAGE_SIZE
                .checked_sub(rev_delta)
                .ok_or(BakError::InvalidPage {
                    file_id: self.header.file_id,
                    page_id: self.header.page_id,
                    detail: "slot entry offset underflow",
                })?;
            let other_offset = usize::from(read_u16_le(self.bytes, entry_pos).ok_or(
                BakError::InvalidPage {
                    file_id: self.header.file_id,
                    page_id: self.header.page_id,
                    detail: "slot entry out of page bounds",
                },
            )?);
            if other_offset > offset && other_offset < end {
                end = other_offset;
            }
        }
        Ok(end)
    }
}

fn validate_unique_slot_offsets(bytes: &[u8], header: &PageHeader) -> BakResult<()> {
    const {
        assert!(PAGE_SIZE.is_multiple_of(64));
    }
    if header.slot_count < 2 {
        return Ok(());
    }
    let mut seen = [0u64; PAGE_SIZE / 64];
    for slot in 0..usize::from(header.slot_count) {
        let rev_delta =
            slot.checked_add(1)
                .and_then(|v| v.checked_mul(2))
                .ok_or(BakError::Overflow {
                    context: "page_slot_rev_delta",
                })?;
        let entry_pos = PAGE_SIZE
            .checked_sub(rev_delta)
            .ok_or(BakError::InvalidPage {
                file_id: header.file_id,
                page_id: header.page_id,
                detail: "slot entry offset underflow",
            })?;
        let offset = usize::from(read_u16_le(bytes, entry_pos).ok_or(BakError::InvalidPage {
            file_id: header.file_id,
            page_id: header.page_id,
            detail: "slot entry out of page bounds",
        })?);
        if offset == 0 || offset >= PAGE_SIZE {
            continue;
        }
        let word_idx = offset / 64;
        let bit_mask = 1u64 << (offset % 64);
        let word = seen.get_mut(word_idx).ok_or(BakError::InvalidPage {
            file_id: header.file_id,
            page_id: header.page_id,
            detail: "slot offset out of page bounds",
        })?;
        if (*word & bit_mask) != 0 {
            return Err(BakError::InvalidPage {
                file_id: header.file_id,
                page_id: header.page_id,
                detail: "duplicate non-zero slot offset",
            });
        }
        *word |= bit_mask;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_page_header_and_computes_allocation_unit_id() {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1; // header_version
        raw[1] = 1; // Data
        raw[6..8].copy_from_slice(&256u16.to_le_bytes()); // m_indexId
        raw[22..24].copy_from_slice(&2u16.to_le_bytes()); // m_slotCnt
        raw[24..28].copy_from_slice(&222i32.to_le_bytes()); // m_objId
        raw[32..36].copy_from_slice(&336i32.to_le_bytes()); // m_pageId
        raw[36..38].copy_from_slice(&1i16.to_le_bytes()); // m_fileId
        // Slot 0 @ 96, Slot 1 @ 200
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        raw[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&200u16.to_le_bytes());

        let page = Page::parse(&raw).expect("valid page");
        assert_eq!(page.header().page_type, PageType::Data);
        assert_eq!(page.header().allocation_unit_id(), 72_057_594_052_476_928);
        assert_eq!(page.slot_offset(0).expect("slot 0"), Some(96));
        assert_eq!(page.slot_offset(1).expect("slot 1"), Some(200));
    }

    #[test]
    fn rejects_invalid_page_sizes_and_out_of_bounds_slots() {
        assert!(matches!(
            Page::parse(&[0u8; 100]),
            Err(BakError::InvalidPage { .. })
        ));

        let mut bad_slots = [0u8; PAGE_SIZE];
        bad_slots[22..24].copy_from_slice(&5000u16.to_le_bytes());
        assert!(matches!(
            Page::parse(&bad_slots),
            Err(BakError::InvalidPage { .. })
        ));

        let mut bad_off = [0u8; PAGE_SIZE];
        bad_off[22..24].copy_from_slice(&1u16.to_le_bytes());
        bad_off[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&50u16.to_le_bytes()); // inside 96-byte header!
        let page = Page::parse(&bad_off).expect("header parses");
        assert!(matches!(
            page.slot_offset(0),
            Err(BakError::InvalidPage { .. })
        ));
    }

    #[test]
    fn rejects_duplicate_non_zero_slot_offsets() {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 1; // Data
        raw[22..24].copy_from_slice(&3u16.to_le_bytes());
        raw[32..36].copy_from_slice(&42i32.to_le_bytes());
        raw[36..38].copy_from_slice(&1i16.to_le_bytes());
        // Slot 0 @ 96, Slot 1 @ 200, Slot 2 @ 96 (duplicate)
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        raw[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&200u16.to_le_bytes());
        raw[PAGE_SIZE - 6..PAGE_SIZE - 4].copy_from_slice(&96u16.to_le_bytes());

        assert!(matches!(
            Page::parse(&raw),
            Err(BakError::InvalidPage {
                file_id: 1,
                page_id: 42,
                detail: "duplicate non-zero slot offset",
            })
        ));
    }

    #[test]
    fn allows_multiple_zero_unused_slots_with_distinct_non_zero_offsets() {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 1; // Data
        raw[22..24].copy_from_slice(&4u16.to_le_bytes());
        raw[32..36].copy_from_slice(&43i32.to_le_bytes());
        raw[36..38].copy_from_slice(&1i16.to_le_bytes());
        // Slot 0 @ 0, Slot 1 @ 96, Slot 2 @ 0, Slot 3 @ 200
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&0u16.to_le_bytes());
        raw[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&96u16.to_le_bytes());
        raw[PAGE_SIZE - 6..PAGE_SIZE - 4].copy_from_slice(&0u16.to_le_bytes());
        raw[PAGE_SIZE - 8..PAGE_SIZE - 6].copy_from_slice(&200u16.to_le_bytes());

        let page = Page::parse(&raw).expect("multiple zero slots are valid");
        assert_eq!(page.slot_offset(0).expect("slot 0"), None);
        assert_eq!(page.slot_offset(1).expect("slot 1"), Some(96));
        assert_eq!(page.slot_offset(2).expect("slot 2"), None);
        assert_eq!(page.slot_offset(3).expect("slot 3"), Some(200));
    }

    #[test]
    fn record_slice_bounds_each_slot_to_next_higher_slot_offset() {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 1; // Data
        raw[22..24].copy_from_slice(&4u16.to_le_bytes());
        raw[32..36].copy_from_slice(&44i32.to_le_bytes());
        raw[36..38].copy_from_slice(&1i16.to_le_bytes());
        // Out-of-order slots plus an unused 0 slot:
        // Slot 0 @ 200, Slot 1 @ 96, Slot 2 @ 0, Slot 3 @ 150
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&200u16.to_le_bytes());
        raw[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&96u16.to_le_bytes());
        raw[PAGE_SIZE - 6..PAGE_SIZE - 4].copy_from_slice(&0u16.to_le_bytes());
        raw[PAGE_SIZE - 8..PAGE_SIZE - 6].copy_from_slice(&150u16.to_le_bytes());

        let page = Page::parse(&raw).expect("valid out-of-order slots");
        let slot_array_start = PAGE_SIZE - 8;
        assert_eq!(
            page.record_slice(1)
                .expect("slot 1")
                .expect("present")
                .len(),
            150 - 96
        );
        assert_eq!(
            page.record_slice(3)
                .expect("slot 3")
                .expect("present")
                .len(),
            200 - 150
        );
        assert_eq!(
            page.record_slice(0)
                .expect("slot 0")
                .expect("present")
                .len(),
            slot_array_start - 200
        );
        assert_eq!(page.record_slice(2).expect("slot 2"), None);
    }

    #[test]
    fn staggered_overlapping_slots_cannot_read_into_neighboring_record() {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 1; // Data
        raw[22..24].copy_from_slice(&2u16.to_le_bytes());
        raw[32..36].copy_from_slice(&45i32.to_le_bytes());
        raw[36..38].copy_from_slice(&1i16.to_le_bytes());
        // Slot 0 @ 96, Slot 1 @ 100 (only 4 bytes apart).
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        raw[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&100u16.to_le_bytes());
        // Craft a record header at offset 96 claiming fixed_len = 64 bytes (overlapping slot 1).
        raw[96] = 0x10;
        raw[97] = 0x00;
        raw[98..100].copy_from_slice(&64u16.to_le_bytes());

        let page = Page::parse(&raw).expect("distinct slot offsets parse");
        let slice0 = page.record_slice(0).expect("slot 0").expect("present");
        assert_eq!(slice0.len(), 4);
        assert!(matches!(
            crate::record::parse_record(slice0, 1, 45, 0),
            Err(BakError::InvalidRecord { .. })
        ));
    }
}
