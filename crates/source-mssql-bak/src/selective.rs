//! Clean-room SQL Server `IAM` (`m_type == 10`) & `PFS` (`m_type == 11`) allocation-map parsers,
//! target `PageSet` builder, and selective compressed-chunk reader.
//!
//! Reference: Microsoft SQL Server Documentation (*Pages and Extents Architecture Guide* —
//! Managing Extent Allocations and Free Space: GAM, SGAM, IAM, PFS) and clean-room binary
//! verification against synthetic SQL Server 2022 factory backups (`p0_none.bak`, `p0_xpress.bak`).

use std::cmp::Ordering;
#[cfg(any(test, feature = "test-support"))]
use std::collections::BTreeSet;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;

use tokio_util::sync::CancellationToken;
use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

#[cfg(any(test, feature = "test-support"))]
use crate::container::ChunkKind;
use crate::container::{
    BakContainer, DEFAULT_COALESCED_CHUNK_SPAN_BYTES, coalesced_chunk_scratch_bytes,
};
use crate::error::{BakError, BakResult};
use crate::le::{read_i16_le, read_i32_le, read_u16_le};
use crate::page::{PAGE_SIZE, Page, PageType};
use crate::reader::BakReadAt;
use crate::xpress::XpressHuffmanDecoder;
use crate::zstd_codec::ZstdChunkDecoder;

/// Number of 8 KiB SQL Server database pages in one uniform extent.
pub const PAGES_PER_EXTENT: i32 = 8;

/// Number of mixed-extent single-page slots in an IAM page's slot 0 header record.
pub const IAM_SINGLE_PAGE_SLOTS: usize = 8;

/// Byte offset of `start_pg` (`page_id: i32 LE`, `file_id: i16 LE`) inside IAM slot 0.
const IAM_START_PAGE_OFFSET: usize = 40;

/// Byte offset of the 8 single-page slots (`8 * 6 = 48` bytes) inside IAM slot 0.
const IAM_SINGLE_SLOTS_OFFSET: usize = 46;

/// Minimum length of IAM slot 0 (`46 + 48 = 94` bytes).
const IAM_HEADER_RECORD_MIN_LEN: usize = IAM_SINGLE_SLOTS_OFFSET + IAM_SINGLE_PAGE_SLOTS * 6;

/// Number of 8 KiB SQL Server database pages in one uniform extent (as `u64`).
const PAGES_PER_EXTENT_U64: u64 = 8;

/// Maximum extent-bitmap payload bytes in slot 1 of an allocation-map page (IAM / DCM:
/// `7,988` bytes = `63,904` extents ≈ 4 GiB GAM interval).
pub(crate) const EXTENT_BITMAP_MAX_BYTES: usize = 7988;

/// Maximum number of uniform extents covered by one SQL Server IAM page's ~4 GiB GAM interval
/// (`7,988 * 8 = 63,904` extents = `511,232` pages).
const IAM_GAM_INTERVAL_EXTENTS: u64 = (EXTENT_BITMAP_MAX_BYTES as u64) * 8;

/// Number of pages tracked by a single SQL Server `PFS` page (`m_type == 11`).
pub const PFS_INTERVAL_PAGES: i32 = 8088;

/// PFS status bit 6 (`0x40`): page is allocated.
pub const PFS_FLAG_ALLOCATED: u8 = 0x40;

/// PFS status bit 5 (`0x20`): page belongs to a mixed extent.
#[cfg(any(test, feature = "test-support"))]
pub const PFS_FLAG_MIXED_EXTENT: u8 = 0x20;

/// PFS status bit 4 (`0x10`): page is an IAM page.
#[cfg(any(test, feature = "test-support"))]
pub const PFS_FLAG_IAM_PAGE: u8 = 0x10;

/// PFS status bit 3 (`0x08`): page contains ghost records.
#[cfg(any(test, feature = "test-support"))]
pub const PFS_FLAG_HAS_GHOST: u8 = 0x08;

/// Physical `(file_id, page_id)` identifier of an 8 KiB SQL Server database page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PageId {
    /// Database file id (`1` for primary `.mdf`).
    pub file_id: i16,
    /// Zero-based page number within `file_id`.
    pub page_id: i32,
}

impl PageId {
    /// Construct a [`PageId`].
    #[must_use]
    pub const fn new(file_id: i16, page_id: i32) -> Self {
        Self { file_id, page_id }
    }

    /// Compute the zero-based extent number (`page_id / 8`) containing this page, if non-negative.
    #[must_use]
    pub fn extent_id(self) -> Option<u64> {
        if self.page_id < 0 {
            return None;
        }
        u64::try_from(self.page_id / PAGES_PER_EXTENT).ok()
    }
}

/// Parsed SQL Server Index Allocation Map (`IAM`, `m_type == 10`) page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IamPage {
    /// 64-bit allocation unit identifier from the IAM page header.
    pub allocation_unit_id: u64,
    /// Physical address of this IAM page itself.
    pub iam_page_id: PageId,
    /// Next IAM page in the allocation-unit IAM chain, if any.
    pub next_iam_page: Option<PageId>,
    /// Starting page of the ~4 GiB GAM interval covered by this IAM page's extent bitmap.
    pub start_page: PageId,
    /// Individual mixed-extent pages owned by this allocation unit (up to 8 entries).
    pub single_page_slots: Vec<PageId>,
    /// Global uniform extent IDs (`extent_id * 8 .. extent_id * 8 + 8` in `start_page.file_id`)
    /// marked allocated in this IAM page's extent bitmap.
    pub allocated_extents: Vec<u64>,
}

impl IamPage {
    /// Parse an [`IamPage`] from a validated [`Page`] whose `page_type == PageType::Iam`.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if `page` is not an IAM page or its slot 0 / slot 1
    /// structures are malformed.
    pub fn parse(page: &Page<'_>) -> BakResult<Self> {
        let mut no_permit = None;
        let mut tracked = 0;
        Self::parse_with_budget(page, None, &mut no_permit, &mut tracked)
    }

    fn parse_with_budget(
        page: &Page<'_>,
        budget: Option<&ByteBudget>,
        permit: &mut Option<BudgetPermit>,
        tracked_bytes: &mut usize,
    ) -> BakResult<Self> {
        let hdr = page.header();
        if hdr.page_type != PageType::Iam {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "expected IAM page (m_type == 10)",
            });
        }
        if hdr.file_id <= 0 || hdr.page_id < 0 {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "IAM page has non-positive file_id or negative page_id",
            });
        }
        if hdr.slot_count < 2 {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "IAM page requires at least 2 slots (header + extent bitmap)",
            });
        }

        let slot0 = page.record_slice(0)?.ok_or(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "IAM page slot 0 (header record) is empty",
        })?;
        let hdr_err = || BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "IAM slot 0 record shorter than 94 bytes",
        };
        let hdr_rec = slot0
            .get(0..IAM_HEADER_RECORD_MIN_LEN)
            .ok_or_else(hdr_err)?;

        let base_page_num = read_i32_le(hdr_rec, IAM_START_PAGE_OFFSET).ok_or_else(hdr_err)?;
        let base_file_num = read_i16_le(hdr_rec, IAM_START_PAGE_OFFSET + 4).ok_or_else(hdr_err)?;
        let start_page = PageId::new(base_file_num, base_page_num);

        let (single_slot_buf, single_slot_count) = parse_iam_single_page_slots(hdr_rec, hdr_err)?;

        // Slot 1 contains a 4-byte fixed record header followed by up to 7988 extent-bitmap bytes.
        let slot1 = page.record_slice(1)?.ok_or(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "IAM page slot 1 (extent bitmap) is empty",
        })?;
        let iam_page_id = PageId::new(hdr.file_id, hdr.page_id);
        let bitmap = slot1_extent_bitmap(slot1, iam_page_id, &IAM_BITMAP_LABELS)?;
        let extent_count: usize = bitmap
            .iter()
            .map(|byte| usize::try_from(byte.count_ones()).unwrap_or(0))
            .sum();

        let single_slots_bytes = single_slot_count
            .checked_mul(std::mem::size_of::<PageId>())
            .ok_or(BakError::Overflow {
                context: "iam_single_slots_budget_mul",
            })?;
        let extents_bytes =
            extent_count
                .checked_mul(std::mem::size_of::<u64>())
                .ok_or(BakError::Overflow {
                    context: "iam_extents_budget_mul",
                })?;
        let heap_bytes =
            single_slots_bytes
                .checked_add(extents_bytes)
                .ok_or(BakError::Overflow {
                    context: "iam_heap_budget_add",
                })?;
        charge_budget_bytes(budget, permit, tracked_bytes, heap_bytes)?;

        let mut single_page_slots = Vec::with_capacity(single_slot_count);
        single_page_slots.extend_from_slice(&single_slot_buf[..single_slot_count]);

        let base_extent = start_page.extent_id().unwrap_or(0);
        let mut allocated_extents = Vec::with_capacity(extent_count);
        decode_slot1_extent_bitmap(
            slot1,
            base_extent,
            iam_page_id,
            &IAM_BITMAP_LABELS,
            &mut allocated_extents,
        )?;

        let next_iam_page = if hdr.next_file_id > 0 && hdr.next_page_id > 0 {
            Some(PageId::new(hdr.next_file_id, hdr.next_page_id))
        } else {
            None
        };

        Ok(Self {
            allocation_unit_id: hdr.allocation_unit_id(),
            iam_page_id,
            next_iam_page,
            start_page,
            single_page_slots,
            allocated_extents,
        })
    }
}

fn parse_iam_single_page_slots(
    hdr_rec: &[u8],
    hdr_err: impl Fn() -> BakError,
) -> BakResult<([PageId; IAM_SINGLE_PAGE_SLOTS], usize)> {
    let mut single_slot_buf = [PageId::new(0, 0); IAM_SINGLE_PAGE_SLOTS];
    let mut single_slot_count = 0usize;
    for slot_i in 0..IAM_SINGLE_PAGE_SLOTS {
        let base = IAM_SINGLE_SLOTS_OFFSET
            .checked_add(slot_i.checked_mul(6).ok_or(BakError::Overflow {
                context: "iam_single_slot_mul",
            })?)
            .ok_or(BakError::Overflow {
                context: "iam_single_slot_off",
            })?;
        let page_num = read_i32_le(hdr_rec, base).ok_or_else(&hdr_err)?;
        let file_num = read_i16_le(hdr_rec, base + 4).ok_or_else(&hdr_err)?;
        if file_num > 0 && page_num >= 0 {
            single_slot_buf[single_slot_count] = PageId::new(file_num, page_num);
            single_slot_count += 1;
        }
    }
    Ok((single_slot_buf, single_slot_count))
}

/// Static error labels for [`decode_slot1_extent_bitmap`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct ExtentBitmapLabels {
    pub(crate) short_header_detail: &'static str,
    pub(crate) extent_bit_context: &'static str,
    pub(crate) extent_u64_context: &'static str,
    pub(crate) global_extent_context: &'static str,
}

const IAM_BITMAP_LABELS: ExtentBitmapLabels = ExtentBitmapLabels {
    short_header_detail: "IAM slot 1 shorter than 4-byte record header",
    extent_bit_context: "iam_extent_bit",
    extent_u64_context: "iam_extent_u64",
    global_extent_context: "iam_global_extent",
};

fn slot1_extent_bitmap<'a>(
    slot1: &'a [u8],
    page_id: PageId,
    labels: &ExtentBitmapLabels,
) -> BakResult<&'a [u8]> {
    let hdr_err = || BakError::InvalidPage {
        file_id: page_id.file_id,
        page_id: page_id.page_id,
        detail: labels.short_header_detail,
    };
    let slot1_hdr = slot1.get(0..4).ok_or_else(hdr_err)?;
    let declared_len = usize::from(read_u16_le(slot1_hdr, 2).ok_or_else(hdr_err)?);
    let bitmap_end = declared_len
        .min(slot1.len())
        .min(4 + EXTENT_BITMAP_MAX_BYTES);
    Ok(if bitmap_end > 4 {
        slot1.get(4..bitmap_end).unwrap_or(&[])
    } else {
        &[]
    })
}

/// Decode a SQL Server allocation-map (IAM / DCM) slot 1 extent bitmap into `out` in ascending
/// global extent order.
pub(crate) fn decode_slot1_extent_bitmap(
    slot1: &[u8],
    base_extent: u64,
    page_id: PageId,
    labels: &ExtentBitmapLabels,
    out: &mut impl Extend<u64>,
) -> BakResult<()> {
    let bitmap = slot1_extent_bitmap(slot1, page_id, labels)?;

    for (byte_idx, &byte) in bitmap.iter().enumerate() {
        if byte == 0 {
            continue;
        }
        for bit in 0..8usize {
            if ((byte >> bit) & 1) != 0 {
                let local_ext = byte_idx
                    .checked_mul(8)
                    .and_then(|v| v.checked_add(bit))
                    .ok_or(BakError::Overflow {
                        context: labels.extent_bit_context,
                    })?;
                let local_u64 = u64::try_from(local_ext).map_err(|_| BakError::Overflow {
                    context: labels.extent_u64_context,
                })?;
                let global_ext = base_extent
                    .checked_add(local_u64)
                    .ok_or(BakError::Overflow {
                        context: labels.global_extent_context,
                    })?;
                out.extend(std::iter::once(global_ext));
            }
        }
    }

    Ok(())
}

/// Parsed SQL Server Page Free Space (`PFS`, `m_type == 11`) page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PfsPage {
    /// Database file id covered by this PFS page.
    pub file_id: i16,
    /// First page id covered by this PFS page (`0` for PFS page 1, else `header.page_id`).
    pub start_page_id: i32,
    /// Allocation status bytes (1 byte per page in `[start_page_id .. start_page_id + len)`).
    status_bytes: Vec<u8>,
}

impl PfsPage {
    /// Parse a [`PfsPage`] from a validated [`Page`] whose `page_type == PageType::Pfs`.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if `page` is not a PFS page or its slot 0 status byte
    /// array is malformed.
    pub fn parse(page: &Page<'_>) -> BakResult<Self> {
        let (file_id, start_page_id, status_slice) = Self::parse_parts(page)?;
        Ok(Self {
            file_id,
            start_page_id,
            status_bytes: status_slice.to_vec(),
        })
    }

    fn parse_parts<'a>(page: &'a Page<'a>) -> BakResult<(i16, i32, &'a [u8])> {
        let hdr = page.header();
        if hdr.page_type != PageType::Pfs {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "expected PFS page (m_type == 11)",
            });
        }
        if hdr.file_id <= 0 || hdr.page_id < 0 {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "PFS page has non-positive file_id or negative page_id",
            });
        }
        if hdr.slot_count < 1 {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "PFS page has zero slots",
            });
        }
        let slot0 = page.record_slice(0)?.ok_or(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "PFS page slot 0 is empty",
        })?;
        let hdr_err = || BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "PFS slot 0 shorter than 4-byte record header",
        };
        let rec_hdr = slot0.get(0..4).ok_or_else(hdr_err)?;
        let fixed_len = usize::from(read_u16_le(rec_hdr, 2).ok_or_else(hdr_err)?);
        let max_bytes = usize::try_from(PFS_INTERVAL_PAGES).unwrap_or(8088);
        let end = fixed_len.min(slot0.len()).min(4 + max_bytes);
        if end < 4 {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "PFS slot 0 fixed_len smaller than 4",
            });
        }
        let status_slice = slot0.get(4..end).unwrap_or(&[]);
        let start_page_id = if hdr.page_id == 1 { 0 } else { hdr.page_id };

        Ok((hdr.file_id, start_page_id, status_slice))
    }

    /// Return the raw PFS status byte for `page_id`, or `None` if outside this PFS interval.
    #[must_use]
    pub fn status_byte(&self, page_id: i32) -> Option<u8> {
        let delta = page_id.checked_sub(self.start_page_id)?;
        let idx = usize::try_from(delta).ok()?;
        self.status_bytes.get(idx).copied()
    }

    /// Returns `Some(true)` if `page_id` has `PFS_FLAG_ALLOCATED` (`0x40`) set.
    #[must_use]
    pub fn is_allocated(&self, page_id: i32) -> Option<bool> {
        self.status_byte(page_id)
            .map(|b| (b & PFS_FLAG_ALLOCATED) != 0)
    }
}

#[cfg(any(test, feature = "test-support"))]
impl PfsPage {
    /// Returns `Some(true)` if `page_id` is marked as an IAM page (`0x10`).
    #[must_use]
    pub fn is_iam_page(&self, page_id: i32) -> Option<bool> {
        self.status_byte(page_id)
            .map(|b| (b & PFS_FLAG_IAM_PAGE) != 0)
    }

    /// Returns `Some(true)` if `page_id` belongs to a mixed extent (`0x20`).
    #[must_use]
    pub fn is_mixed_extent(&self, page_id: i32) -> Option<bool> {
        self.status_byte(page_id)
            .map(|b| (b & PFS_FLAG_MIXED_EXTENT) != 0)
    }

    /// Returns `Some(true)` if `page_id` has ghost records (`0x08`).
    #[must_use]
    pub fn has_ghost_records(&self, page_id: i32) -> Option<bool> {
        self.status_byte(page_id)
            .map(|b| (b & PFS_FLAG_HAS_GHOST) != 0)
    }

    /// Count of pages marked allocated in this PFS page.
    #[must_use]
    pub fn allocated_page_count(&self) -> usize {
        self.status_bytes
            .iter()
            .filter(|&&b| (b & PFS_FLAG_ALLOCATED) != 0)
            .count()
    }
}

/// Collection of parsed [`PfsPage`]s indexed by `(file_id, pfs_interval_index)`.
#[derive(Debug, Default, Clone)]
pub struct PfsMap {
    intervals: HashMap<(i16, i32), PfsPage>,
}

impl PfsMap {
    /// Insert a parsed [`PfsPage`] into this map.
    pub fn insert(&mut self, pfs: PfsPage) {
        let interval = pfs.start_page_id / PFS_INTERVAL_PAGES;
        self.intervals.insert((pfs.file_id, interval), pfs);
    }

    fn interval_status_bytes_len(&self, file_id: i16, start_page_id: i32) -> Option<usize> {
        let interval = start_page_id / PFS_INTERVAL_PAGES;
        self.intervals
            .get(&(file_id, interval))
            .map(|pfs| pfs.status_bytes.len())
    }

    /// Number of indexed PFS intervals.
    #[must_use]
    pub fn len(&self) -> usize {
        self.intervals.len()
    }

    /// Returns `true` if no PFS pages are indexed.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.intervals.is_empty()
    }

    /// Check whether `pid` is allocated according to its covering [`PfsPage`].
    ///
    /// If no PFS page covers `(pid.file_id, pid.page_id)` (for example in a partial synthetic
    /// fixture), returns `true` so IAM-allocated pages are not spuriously dropped.
    #[must_use]
    pub fn is_allocated(&self, pid: PageId) -> bool {
        if pid.page_id < 0 {
            return false;
        }
        self.allocation(pid).unwrap_or(true)
    }

    /// Whether the covering [`PfsPage`] marks `pid` as allocated, or `None` if none covers it.
    #[must_use]
    pub fn allocation(&self, pid: PageId) -> Option<bool> {
        let interval = pid.page_id.checked_div(PFS_INTERVAL_PAGES)?;
        self.intervals
            .get(&(pid.file_id, interval))
            .map(|pfs| pfs.is_allocated(pid.page_id).unwrap_or(false))
    }

    /// Check whether at least one of the 8 pages in uniform extent `extent_id` of `file_id` is
    /// marked allocated in its covering [`PfsPage`].
    ///
    /// Because [`PFS_INTERVAL_PAGES`] (`8088`) is an exact multiple of [`PAGES_PER_EXTENT`] (`8`),
    /// all 8 pages of a uniform extent always reside in a single PFS interval, requiring at most
    /// one hash lookup per extent. If no PFS page covers that interval, returns `true` (preserving
    /// [`Self::is_allocated`] fallback semantics).
    #[must_use]
    pub fn extent_has_allocated_page(&self, file_id: i16, extent_id: u64) -> bool {
        let Ok(ext_i32) = i32::try_from(extent_id) else {
            return false;
        };
        let Some(first_pid) = ext_i32.checked_mul(PAGES_PER_EXTENT) else {
            return false;
        };
        let interval = first_pid / PFS_INTERVAL_PAGES;
        let Some(pfs) = self.intervals.get(&(file_id, interval)) else {
            return true;
        };
        if let Some(delta) = first_pid.checked_sub(pfs.start_page_id)
            && let Ok(start_idx) = usize::try_from(delta)
            && let Some(slice) = pfs.status_bytes.get(start_idx..start_idx + 8)
        {
            return slice.iter().any(|&b| (b & PFS_FLAG_ALLOCATED) != 0);
        }
        (0..PAGES_PER_EXTENT).any(|delta| {
            first_pid
                .checked_add(delta)
                .is_some_and(|pid| pfs.is_allocated(pid).unwrap_or(false))
        })
    }

    /// Return an 8-bit allocation mask for the 8 pages of uniform extent `extent_id` in `file_id`
    /// (bit `d` corresponds to `extent_id * 8 + d`).
    ///
    /// Preserves [`Self::is_allocated`] fallback semantics: if no PFS page covers the interval,
    /// returns `0xFF` (all 8 pages treated as allocated).
    #[must_use]
    pub(crate) fn extent_allocated_mask(&self, file_id: i16, extent_id: u64) -> u8 {
        let Ok(ext_i32) = i32::try_from(extent_id) else {
            return 0;
        };
        let Some(first_pid) = ext_i32.checked_mul(PAGES_PER_EXTENT) else {
            return 0;
        };
        let interval = first_pid / PFS_INTERVAL_PAGES;
        let Some(pfs) = self.intervals.get(&(file_id, interval)) else {
            return u8::MAX;
        };
        if let Some(delta) = first_pid.checked_sub(pfs.start_page_id)
            && let Ok(start_idx) = usize::try_from(delta)
            && let Some(slice) = pfs.status_bytes.get(start_idx..start_idx + 8)
        {
            let mut mask = 0u8;
            for (i, &b) in slice.iter().enumerate() {
                if (b & PFS_FLAG_ALLOCATED) != 0 {
                    mask |= 1u8 << i;
                }
            }
            return mask;
        }
        let mut mask = 0u8;
        for delta in 0..PAGES_PER_EXTENT {
            let Some(pid) = first_pid.checked_add(delta) else {
                break;
            };
            if pfs.is_allocated(pid).unwrap_or(false) {
                mask |= 1u8 << delta;
            }
        }
        mask
    }
}

/// Contiguous half-open extent range `[start_extent, end_extent)` within a single database file,
/// directly corresponding to [`unbak_core::PartitionSpec::Selective`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ExtentRange {
    /// Database file id.
    pub file_id: u16,
    /// Inclusive starting extent number (`page_id / 8`).
    pub start_extent: u64,
    /// Exclusive ending extent number.
    pub end_extent: u64,
}

/// Deterministic set of target SQL Server data pages belonging to selected allocation units,
/// constructed from `IAM` pages and filtered through `PFS` allocation status bytes.
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PageSet {
    pages: BTreeSet<PageId>,
}

#[cfg(any(test, feature = "test-support"))]
impl PageSet {
    /// Build a [`PageSet`] from parsed `iam_pages` matching `target_aus`, filtering out any
    /// unallocated pages via `pfs_map`.
    #[must_use]
    pub fn from_iam_and_pfs(
        iam_pages: &[IamPage],
        pfs_map: &PfsMap,
        target_aus: &HashSet<u64>,
    ) -> Self {
        let mut page_set = Self::default();
        for iam in iam_pages {
            if target_aus.contains(&iam.allocation_unit_id) {
                page_set.extend_from_iam_page(iam, pfs_map);
            }
        }
        page_set
    }

    fn extend_from_iam_page(&mut self, iam: &IamPage, pfs_map: &PfsMap) {
        for &single in &iam.single_page_slots {
            if pfs_map.is_allocated(single) {
                self.pages.insert(single);
            }
        }
        let fid = iam.start_page.file_id;
        if fid <= 0 {
            return;
        }
        for &ext in &iam.allocated_extents {
            let Ok(ext_i32) = i32::try_from(ext) else {
                continue;
            };
            let Some(first_pid) = ext_i32.checked_mul(PAGES_PER_EXTENT) else {
                continue;
            };
            for delta in 0..PAGES_PER_EXTENT {
                let Some(pid) = first_pid.checked_add(delta) else {
                    break;
                };
                let page_id = PageId::new(fid, pid);
                if pfs_map.is_allocated(page_id) {
                    self.pages.insert(page_id);
                }
            }
        }
    }

    /// Returns `true` if `pid` is included in this target page set.
    #[must_use]
    pub fn contains(&self, pid: PageId) -> bool {
        self.pages.contains(&pid)
    }

    /// Number of target pages in this set.
    #[must_use]
    pub fn len(&self) -> usize {
        self.pages.len()
    }

    /// Returns `true` if this set contains no pages.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.pages.is_empty()
    }

    /// Iterate over target [`PageId`]s in deterministic ascending `(file_id, page_id)` order.
    pub fn iter(&self) -> impl Iterator<Item = &PageId> {
        self.pages.iter()
    }

    /// Coalesce target pages into deterministic contiguous [`ExtentRange`]s per database file,
    /// splitting any range exceeding `max_extents_per_partition` extents.
    #[must_use]
    pub fn extent_ranges(&self, max_extents_per_partition: u64) -> Vec<ExtentRange> {
        let cap = max_extents_per_partition.max(1);
        let mut extents_by_file: BTreeMap<u16, BTreeSet<u64>> = BTreeMap::new();

        for &pid in &self.pages {
            let Ok(fid_u16) = u16::try_from(pid.file_id) else {
                continue;
            };
            if let Some(ext) = pid.extent_id() {
                extents_by_file.entry(fid_u16).or_default().insert(ext);
            }
        }

        let mut ranges = Vec::new();
        for (file_id, extents) in extents_by_file {
            let mut cur_start: Option<u64> = None;
            let mut cur_end: u64 = 0;

            for ext in extents {
                match cur_start {
                    None => {
                        cur_start = Some(ext);
                        cur_end = ext.saturating_add(1);
                    }
                    Some(start) => {
                        if ext == cur_end && cur_end.saturating_sub(start) < cap {
                            cur_end = ext.saturating_add(1);
                        } else {
                            ranges.push(ExtentRange {
                                file_id,
                                start_extent: start,
                                end_extent: cur_end,
                            });
                            cur_start = Some(ext);
                            cur_end = ext.saturating_add(1);
                        }
                    }
                }
            }

            if let Some(start) = cur_start {
                ranges.push(ExtentRange {
                    file_id,
                    start_extent: start,
                    end_extent: cur_end,
                });
            }
        }

        ranges
    }
}

/// Run of consecutive database pages stored back to back in the MTF stream that share an owner.
///
/// Backups store pages in page order, so runs keep the index proportional to extents rather than
/// to pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PageRun {
    /// First page in the run.
    start: PageId,
    /// Number of pages in the run (`>= 1`).
    pages: u32,
    /// Observation order, used to resolve overlaps with last-writer-wins semantics.
    seq: u32,
    /// MTF byte offset of `start`.
    mtf_offset: u64,
    /// Owning allocation unit, or `None` for pages that hold neither row data nor LOB data.
    data_or_lob_au: Option<u64>,
}

impl PageRun {
    /// First page id after the run (`i64` so runs ending at `i32::MAX` cannot overflow).
    fn end_page_id(&self) -> i64 {
        i64::from(self.start.page_id) + i64::from(self.pages)
    }

    /// Whether `pid` at `mtf_offset` directly continues this run.
    fn is_continued_by(&self, pid: PageId, mtf_offset: u64, au: Option<u64>) -> bool {
        self.start.file_id == pid.file_id
            && self.end_page_id() == i64::from(pid.page_id)
            && self.data_or_lob_au == au
            && self.pages < u32::MAX
            && u64::from(self.pages)
                .checked_mul(PAGE_SIZE as u64)
                .and_then(|len| self.mtf_offset.checked_add(len))
                == Some(mtf_offset)
    }

    /// Restrict the run to page ids in `lower..upper`, or `None` if nothing remains.
    fn clamp(&self, lower: i64, upper: i64) -> Option<Self> {
        let first = i64::from(self.start.page_id);
        let from = first.max(lower);
        let to = self.end_page_id().min(upper);
        let pages = u32::try_from(to.checked_sub(from)?)
            .ok()
            .filter(|&n| n > 0)?;
        let skipped = u64::try_from(from - first).ok()?;
        Some(Self {
            start: PageId::new(self.start.file_id, i32::try_from(from).ok()?),
            pages,
            mtf_offset: self.mtf_offset + skipped * PAGE_SIZE as u64,
            ..*self
        })
    }

    /// Iterate over every `(PageId, mtf_offset)` in the run.
    fn iter(self) -> impl Iterator<Item = (PageId, u64)> {
        (0..self.pages).map_while(move |delta| {
            let page_id = i32::try_from(i64::from(self.start.page_id) + i64::from(delta)).ok()?;
            Some((
                PageId::new(self.start.file_id, page_id),
                self.mtf_offset + u64::from(delta) * PAGE_SIZE as u64,
            ))
        })
    }
}

/// Sort `runs` by page and resolve pages observed more than once with last-writer-wins semantics.
///
/// Backups copy the start of each file a second time, so overlaps are normal but few. Only
/// overlapping runs are resolved through a temporary map; the rest are sorted in place.
fn sort_and_dedup_runs_last_writer_wins(runs: &mut Vec<PageRun>) {
    runs.sort_unstable_by_key(|run| (run.start, run.seq));
    let mut resolved: Vec<PageRun> = Vec::new();
    let mut kept = 0usize;
    let mut group_start = 0usize;
    while group_start < runs.len() {
        let first = runs[group_start];
        let mut covered_to = first.end_page_id();
        let mut group_end = group_start + 1;
        while let Some(next) = runs.get(group_end)
            && next.start.file_id == first.start.file_id
            && i64::from(next.start.page_id) < covered_to
        {
            covered_to = covered_to.max(next.end_page_id());
            group_end += 1;
        }
        if group_end - group_start == 1 {
            runs[kept] = first;
            kept += 1;
        } else {
            resolved.extend(resolve_overlapping_runs(&mut runs[group_start..group_end]));
        }
        group_start = group_end;
    }
    if resolved.is_empty() {
        return;
    }
    runs.truncate(kept);
    runs.append(&mut resolved);
    runs.sort_unstable_by_key(|run| run.start);
}

/// Resolve one group of overlapping `runs` so the most recently observed copy of each page wins.
fn resolve_overlapping_runs(runs: &mut [PageRun]) -> impl Iterator<Item = PageRun> + use<> {
    runs.sort_unstable_by_key(|run| run.seq);
    let mut resolved: BTreeMap<PageId, PageRun> = BTreeMap::new();
    for run in runs.iter().copied() {
        let start = i64::from(run.start.page_id);
        let end = run.end_page_id();
        let mut covered: Vec<PageRun> = resolved
            .range(..run.start)
            .next_back()
            .map(|(_, prev)| *prev)
            .filter(|prev| prev.end_page_id() > start)
            .into_iter()
            .collect();
        covered.extend(
            resolved
                .range(run.start..)
                .map(|(_, next)| *next)
                .take_while(|next| i64::from(next.start.page_id) < end),
        );
        for old in covered {
            resolved.remove(&old.start);
            for part in [old.clamp(i64::MIN, start), old.clamp(end, i64::MAX)]
                .into_iter()
                .flatten()
            {
                resolved.insert(part.start, part);
            }
        }
        resolved.insert(run.start, run);
    }
    resolved.into_values()
}

/// Charge an exact number of heap bytes against an optional [`ByteBudget`], consuming pre-reserved
/// headroom first and acquiring only the deficit into `permit` before allocating.
fn charge_budget_bytes(
    budget: Option<&ByteBudget>,
    permit: &mut Option<BudgetPermit>,
    total_tracked_bytes: &mut usize,
    bytes: usize,
) -> BakResult<()> {
    if bytes == 0 {
        return Ok(());
    }
    let Some(budget) = budget else {
        return Ok(());
    };
    let permit_bytes = permit.as_ref().map_or(0, BudgetPermit::bytes);
    let headroom = permit_bytes.saturating_sub(*total_tracked_bytes);
    if bytes <= headroom {
        *total_tracked_bytes = total_tracked_bytes.saturating_add(bytes);
        return Ok(());
    }
    let deficit = bytes - headroom;
    let extra = match budget.try_acquire(deficit) {
        Ok(Some(extra)) => extra,
        Ok(None) | Err(CoreError::BudgetExceeded { .. }) => {
            return Err(BakError::Core(CoreError::BudgetExceeded {
                requested: permit_bytes.saturating_add(deficit),
                capacity: budget.capacity(),
            }));
        }
        Err(err) => return Err(BakError::Core(err)),
    };
    if let Some(active) = permit.as_mut() {
        active.merge(extra).map_err(BakError::Core)?;
    } else {
        *permit = Some(extra);
    }
    *total_tracked_bytes = total_tracked_bytes.saturating_add(bytes);
    Ok(())
}

/// Compute the next geometric capacity target for a `Vec` that needs room for `additional`
/// elements beyond `len`, optionally capping the growth step `target - cap` via halving when
/// budget headroom is tight (while always covering at least `len + additional`).
#[must_use]
pub(crate) fn geometric_target_capacity(
    len: usize,
    cap: usize,
    additional: usize,
    max_add_elems: Option<usize>,
) -> usize {
    let min_target = len.saturating_add(additional);
    if min_target <= cap {
        return cap;
    }
    let min_add = min_target.saturating_sub(cap);
    let desired_target = cap.saturating_mul(2).max(min_target);
    let mut add = desired_target.saturating_sub(cap);
    if let Some(limit) = max_add_elems {
        while add > min_add && add > limit {
            add = (add / 2).max(min_add);
        }
    }
    cap.saturating_add(add)
}

/// Reserve additional capacity for `vec` against an optional [`ByteBudget`], consuming pre-reserved
/// headroom first and acquiring only the deficit into `permit` before allocating.
fn reserve_budgeted<T>(
    vec: &mut Vec<T>,
    budget: Option<&ByteBudget>,
    permit: &mut Option<BudgetPermit>,
    total_tracked_bytes: &mut usize,
) -> BakResult<()> {
    const INITIAL_CAPACITY: usize = 16;

    if vec.len() < vec.capacity() {
        return Ok(());
    }
    let elem_size = std::mem::size_of::<T>();
    let cur_cap = vec.capacity();
    let desired_add = if cur_cap == 0 {
        INITIAL_CAPACITY
    } else {
        cur_cap
    };

    let Some(budget) = budget else {
        vec.reserve(desired_add);
        return Ok(());
    };
    if elem_size == 0 {
        vec.reserve(desired_add);
        return Ok(());
    }

    let permit_bytes = permit.as_ref().map_or(0, BudgetPermit::bytes);
    let headroom = permit_bytes.saturating_sub(*total_tracked_bytes);
    let desired_bytes = desired_add
        .checked_mul(elem_size)
        .ok_or(BakError::Overflow {
            context: "alloc_index_budget_mul",
        })?;
    if desired_bytes <= headroom {
        *total_tracked_bytes = total_tracked_bytes.saturating_add(desired_bytes);
        vec.reserve_exact(desired_add);
        return Ok(());
    }

    let acquire_add = |add: usize| -> BakResult<Option<(usize, Option<BudgetPermit>)>> {
        let delta_bytes = add.checked_mul(elem_size).ok_or(BakError::Overflow {
            context: "alloc_index_budget_mul",
        })?;
        if delta_bytes <= headroom {
            return Ok(Some((delta_bytes, None)));
        }
        let deficit = delta_bytes - headroom;
        match budget.try_acquire(deficit) {
            Ok(Some(extra)) => Ok(Some((delta_bytes, Some(extra)))),
            Ok(None) | Err(CoreError::BudgetExceeded { .. }) => Ok(None),
            Err(err) => Err(BakError::Core(err)),
        }
    };

    let avail_elems = headroom.saturating_add(budget.available()) / elem_size;
    let mut step = desired_add;
    while step > 1 && step > avail_elems {
        step /= 2;
    }
    let mut acquired = None;
    while step > 0 {
        if let Some((bytes, extra)) = acquire_add(step)? {
            acquired = Some((step, bytes, extra));
            break;
        }
        step /= 2;
    }

    let Some((actual_add, delta_bytes, extra_permit)) = acquired else {
        let deficit = elem_size.saturating_sub(headroom);
        return Err(BakError::Core(CoreError::BudgetExceeded {
            requested: permit_bytes.saturating_add(deficit),
            capacity: budget.capacity(),
        }));
    };

    if let Some(extra) = extra_permit {
        if let Some(active) = permit.as_mut() {
            active.merge(extra).map_err(BakError::Core)?;
        } else {
            *permit = Some(extra);
        }
    }
    *total_tracked_bytes = total_tracked_bytes.saturating_add(delta_bytes);
    vec.reserve_exact(actual_add);
    Ok(())
}

/// Extracted allocation metadata and page-to-MTF-offset mapping collected during backup inspection.
#[derive(Debug, Default, Clone)]
pub struct AllocationIndex {
    /// All parsed `IAM` pages (`m_type == 10`), sorted by
    /// `(allocation_unit_id, start_page, iam_page_id)`.
    iam_pages: Vec<IamPage>,
    /// Sorted, deduplicated `(allocation_unit_id, PageId)` pairs for all mixed-extent
    /// `single_page_slots` across `iam_pages`.
    single_page_slots: Vec<(u64, PageId)>,
    /// All parsed `PFS` pages (`m_type == 11`).
    pub pfs_map: PfsMap,
    /// Sorted, non-overlapping page runs mapping `(file_id, page_id)` to its byte offset inside
    /// the uncompressed MTF stream.
    page_runs: Vec<PageRun>,
}

/// Build the sorted, deduplicated `(allocation_unit_id, PageId)` index of all mixed-extent
/// single-page slots across `iam_pages`.
fn build_single_page_slots(iam_pages: &[IamPage]) -> Vec<(u64, PageId)> {
    let total_slots = iam_pages
        .iter()
        .try_fold(0usize, |acc, iam| {
            acc.checked_add(iam.single_page_slots.len())
        })
        .unwrap_or(0);
    let mut slots = Vec::with_capacity(total_slots);
    for iam in iam_pages {
        for &pid in &iam.single_page_slots {
            slots.push((iam.allocation_unit_id, pid));
        }
    }
    slots.sort_unstable();
    slots.dedup();
    slots.shrink_to_fit();
    slots
}

/// Return the contiguous subslice of `iam_pages` (sorted by `start_page` for a single allocation
/// unit) whose GAM interval (`IAM_GAM_INTERVAL_EXTENTS` extents starting at `start_page`) can
/// cover uniform extent `ext` in `file_id`.
fn iam_pages_covering_extent(iam_pages: &[IamPage], file_id: i16, ext: u64) -> &[IamPage] {
    let min_base_extent = ext.saturating_sub(IAM_GAM_INTERVAL_EXTENTS - 1);
    let min_start_page_id = if min_base_extent == 0 {
        i32::MIN
    } else {
        i32::try_from(min_base_extent.saturating_mul(PAGES_PER_EXTENT_U64)).unwrap_or(i32::MAX)
    };
    let max_start_page_id = i32::try_from(
        ext.saturating_mul(PAGES_PER_EXTENT_U64)
            .saturating_add(PAGES_PER_EXTENT_U64 - 1),
    )
    .unwrap_or(i32::MAX);

    let min_start = PageId::new(file_id, min_start_page_id);
    let max_start = PageId::new(file_id, max_start_page_id);

    let start = iam_pages.partition_point(|iam| iam.start_page < min_start);
    let end = start + iam_pages[start..].partition_point(|iam| iam.start_page <= max_start);
    &iam_pages[start..end]
}

const ALLOC_METADATA_HEADROOM_BYTES_PER_PAGE: usize = 64;
const ALLOC_METADATA_HEADROOM_CAP_BYTES: usize = 32 * 1024;

/// Streaming builder for [`AllocationIndex`] that parses `IAM`/`PFS` pages on the fly and
/// records compact runs of consecutive pages under optional [`ByteBudget`] accounting
/// without retaining raw 8 KiB page buffers in memory.
#[derive(Debug, Default)]
pub struct AllocationIndexBuilder {
    iam_pages: Vec<IamPage>,
    pfs_map: PfsMap,
    page_runs: Vec<PageRun>,
    tracked_bytes: usize,
    budget: Option<Arc<ByteBudget>>,
    // Declared last so all owned vectors drop before the permit releases bytes to `ByteBudget`.
    permit: Option<BudgetPermit>,
}

impl AllocationIndexBuilder {
    /// Construct an empty, unbudgeted [`AllocationIndexBuilder`].
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Construct an empty [`AllocationIndexBuilder`] that accounts for its internal page-offset
    /// buffer growth against `budget`.
    #[must_use]
    pub fn with_budget(budget: Arc<ByteBudget>) -> Self {
        Self {
            budget: Some(budget),
            ..Self::default()
        }
    }

    /// Return the total [`ByteBudget`] bytes currently held by this builder's permit.
    #[must_use]
    pub(crate) fn permit_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    /// Compute `(target_runs_capacity, extra_headroom_bytes)` for `additional_pages` upcoming
    /// observations, optionally bounding total growth bytes to `max_total_bytes`.
    fn target_runs_for_pages(
        &self,
        additional_pages: usize,
        max_total_bytes: Option<usize>,
    ) -> (usize, usize) {
        let headroom = self.permit_bytes().saturating_sub(self.tracked_bytes);
        let needed_headroom = additional_pages
            .saturating_mul(ALLOC_METADATA_HEADROOM_BYTES_PER_PAGE)
            .min(ALLOC_METADATA_HEADROOM_CAP_BYTES);
        let extra_headroom = needed_headroom.saturating_sub(headroom);
        let max_runs_add = self.budget.as_deref().map(|budget| {
            let budget_limit = budget.capacity().saturating_sub(self.permit_bytes());
            let effective_limit =
                max_total_bytes.map_or(budget_limit, |limit| limit.min(budget_limit));
            effective_limit.saturating_sub(extra_headroom) / std::mem::size_of::<PageRun>()
        });
        let target_runs = geometric_target_capacity(
            self.page_runs.len(),
            self.page_runs.capacity(),
            additional_pages,
            max_runs_add,
        );
        (target_runs, extra_headroom)
    }

    /// Compute the exact additional [`ByteBudget`] bytes required to pre-reserve geometric
    /// capacity for `additional_pages` upcoming page observations (plus modest IAM/PFS headroom),
    /// optionally bounding geometric over-reservation to `max_total_bytes` via halving.
    #[must_use]
    pub(crate) fn additional_budget_bytes_for_pages(
        &self,
        additional_pages: usize,
        max_total_bytes: Option<usize>,
    ) -> usize {
        if self.budget.is_none() || additional_pages == 0 {
            return 0;
        }
        let (target_runs, extra_headroom) =
            self.target_runs_for_pages(additional_pages, max_total_bytes);
        let runs_bytes = target_runs
            .saturating_sub(self.page_runs.capacity())
            .saturating_mul(std::mem::size_of::<PageRun>());
        runs_bytes.saturating_add(extra_headroom)
    }

    /// Pre-reserve internal buffer capacity for up to `additional_pages` upcoming observations
    /// using a caller-supplied [`BudgetPermit`], avoiding nested `ByteBudget` acquisitions while
    /// a scan window permit is held.
    pub(crate) fn reserve_with_permit(
        &mut self,
        additional_pages: usize,
        max_total_bytes: Option<usize>,
        permit: BudgetPermit,
    ) -> BakResult<()> {
        let (target_runs, _) = self.target_runs_for_pages(additional_pages, max_total_bytes);
        let runs_add = target_runs.saturating_sub(self.page_runs.capacity());
        let runs_bytes = runs_add.saturating_mul(std::mem::size_of::<PageRun>());

        if let Some(active) = self.permit.as_mut() {
            active.merge(permit).map_err(BakError::Core)?;
        } else {
            self.permit = Some(permit);
        }
        self.tracked_bytes = self.tracked_bytes.saturating_add(runs_bytes);
        if runs_add > 0 {
            // `reserve_exact` counts from `len`, so reserving `target_runs - len` grows capacity
            // to `target_runs` (adding exactly `runs_add`).
            let reserve_from_len = target_runs.saturating_sub(self.page_runs.len());
            self.page_runs.reserve_exact(reserve_from_len);
        }
        Ok(())
    }

    /// Whether an already observed `PFS` page marks `pid` as allocated, or `None` if no observed
    /// `PFS` page covers it.
    #[must_use]
    pub(crate) fn pfs_allocation(&self, pid: PageId) -> Option<bool> {
        self.pfs_map.allocation(pid)
    }

    /// Observe a single parsed non-zero 8 KiB SQL Server [`Page`] at logical MTF offset `mtf_off`.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if an `IAM` or `PFS` page is malformed, or
    /// [`BakError::Core`] with [`CoreError::BudgetExceeded`] if internal buffer growth exceeds
    /// the configured [`ByteBudget`].
    pub fn observe_page(&mut self, mtf_off: u64, page: &Page<'_>) -> BakResult<()> {
        let hdr = page.header();
        if hdr.file_id > 0 && hdr.page_id >= 0 {
            let au = matches!(
                hdr.page_type,
                PageType::Data | PageType::TextMix | PageType::TextTree
            )
            .then(|| hdr.allocation_unit_id());
            let pid = PageId::new(hdr.file_id, hdr.page_id);
            if let Some(last) = self.page_runs.last_mut()
                && last.is_continued_by(pid, mtf_off, au)
            {
                last.pages += 1;
            } else {
                let seq = u32::try_from(self.page_runs.len()).map_err(|_| BakError::Overflow {
                    context: "alloc_index_run_count",
                })?;
                reserve_budgeted(
                    &mut self.page_runs,
                    self.budget.as_deref(),
                    &mut self.permit,
                    &mut self.tracked_bytes,
                )?;
                self.page_runs.push(PageRun {
                    start: pid,
                    pages: 1,
                    seq,
                    mtf_offset: mtf_off,
                    data_or_lob_au: au,
                });
            }
        }
        match hdr.page_type {
            PageType::Iam if hdr.file_id > 0 && hdr.page_id >= 0 => {
                reserve_budgeted(
                    &mut self.iam_pages,
                    self.budget.as_deref(),
                    &mut self.permit,
                    &mut self.tracked_bytes,
                )?;
                let iam = IamPage::parse_with_budget(
                    page,
                    self.budget.as_deref(),
                    &mut self.permit,
                    &mut self.tracked_bytes,
                )?;
                let slot_index_bytes = iam
                    .single_page_slots
                    .len()
                    .checked_mul(std::mem::size_of::<(u64, PageId)>())
                    .ok_or(BakError::Overflow {
                        context: "iam_slot_index_budget_mul",
                    })?;
                charge_budget_bytes(
                    self.budget.as_deref(),
                    &mut self.permit,
                    &mut self.tracked_bytes,
                    slot_index_bytes,
                )?;
                self.iam_pages.push(iam);
            }
            PageType::Pfs if hdr.file_id > 0 && hdr.page_id >= 0 => {
                let (file_id, start_page_id, status_slice) = PfsPage::parse_parts(page)?;
                let delta_bytes = match self
                    .pfs_map
                    .interval_status_bytes_len(file_id, start_page_id)
                {
                    Some(existing_len) => status_slice.len().saturating_sub(existing_len),
                    None => std::mem::size_of::<((i16, i32), PfsPage)>()
                        .checked_add(status_slice.len())
                        .ok_or(BakError::Overflow {
                            context: "pfs_budget_add",
                        })?,
                };
                charge_budget_bytes(
                    self.budget.as_deref(),
                    &mut self.permit,
                    &mut self.tracked_bytes,
                    delta_bytes,
                )?;
                self.pfs_map.insert(PfsPage {
                    file_id,
                    start_page_id,
                    status_bytes: status_slice.to_vec(),
                });
            }
            _ => {}
        }
        Ok(())
    }

    /// Consume this builder and produce the final [`AllocationIndex`], retaining page offsets
    /// only for `Data`/`TextMix`/`TextTree` pages whose allocation unit belongs to `relevant_aus`
    /// (or all valid pages when `relevant_aus` is `None`).
    ///
    /// Duplicate [`PageId`] entries are deduplicated with last-writer-wins semantics.
    #[must_use]
    pub fn finish(mut self, relevant_aus: Option<&HashSet<u64>>) -> AllocationIndex {
        sort_and_dedup_runs_last_writer_wins(&mut self.page_runs);
        // `IAM` pages can be freed or copied twice like any other page: keep the latest live copy.
        let pfs_map = &self.pfs_map;
        self.iam_pages
            .retain(|iam| pfs_map.is_allocated(iam.iam_page_id));
        self.iam_pages.sort_by_key(|iam| iam.iam_page_id);
        self.iam_pages.reverse();
        self.iam_pages.dedup_by_key(|iam| iam.iam_page_id);
        self.iam_pages
            .sort_by_key(|iam| (iam.allocation_unit_id, iam.start_page, iam.iam_page_id));
        let single_page_slots = build_single_page_slots(&self.iam_pages);

        let mut index = AllocationIndex {
            iam_pages: self.iam_pages,
            single_page_slots,
            pfs_map: self.pfs_map,
            page_runs: self.page_runs,
        };
        if let Some(aus) = relevant_aus {
            index.retain_page_offsets_for_aus(aus);
        }
        index.page_runs.shrink_to_fit();
        index
    }
}

fn push_coalesced_extent(
    ranges: &mut Vec<ExtentRange>,
    cur: &mut Option<ExtentRange>,
    file_id: u16,
    ext: u64,
    cap: u64,
) {
    match cur {
        Some(r)
            if r.file_id == file_id
                && ext == r.end_extent
                && r.end_extent.saturating_sub(r.start_extent) < cap =>
        {
            r.end_extent = ext.saturating_add(1);
        }
        Some(r) => {
            ranges.push(*r);
            *r = ExtentRange {
                file_id,
                start_extent: ext,
                end_extent: ext.saturating_add(1),
            };
        }
        None => {
            *cur = Some(ExtentRange {
                file_id,
                start_extent: ext,
                end_extent: ext.saturating_add(1),
            });
        }
    }
}

impl AllocationIndex {
    /// Construct an [`AllocationIndex`] from pre-built components, sorting `iam_pages` by
    /// `(allocation_unit_id, start_page, iam_page_id)`, indexing mixed-extent single-page slots,
    /// and sorting/deduplicating `page_mtf_offsets` with last-writer-wins semantics.
    #[must_use]
    pub fn from_parts(
        mut iam_pages: Vec<IamPage>,
        pfs_map: PfsMap,
        page_mtf_offsets: Vec<(PageId, u64)>,
    ) -> Self {
        iam_pages.sort_by_key(|iam| (iam.allocation_unit_id, iam.start_page, iam.iam_page_id));
        let single_page_slots = build_single_page_slots(&iam_pages);
        let mut page_runs: Vec<PageRun> = Vec::new();
        for (pid, mtf_offset) in page_mtf_offsets {
            if let Some(last) = page_runs.last_mut()
                && last.is_continued_by(pid, mtf_offset, None)
            {
                last.pages += 1;
                continue;
            }
            page_runs.push(PageRun {
                start: pid,
                pages: 1,
                seq: u32::try_from(page_runs.len()).unwrap_or(u32::MAX),
                mtf_offset,
                data_or_lob_au: None,
            });
        }
        sort_and_dedup_runs_last_writer_wins(&mut page_runs);
        Self {
            iam_pages,
            single_page_slots,
            pfs_map,
            page_runs,
        }
    }

    /// Return all parsed `IAM` pages sorted by `(allocation_unit_id, start_page, iam_page_id)`.
    #[must_use]
    pub fn iam_pages(&self) -> &[IamPage] {
        &self.iam_pages
    }

    /// Return the contiguous slice of parsed `IAM` pages belonging to `allocation_unit_id`.
    #[must_use]
    pub fn iam_pages_for_au(&self, allocation_unit_id: u64) -> &[IamPage] {
        let start = self
            .iam_pages
            .partition_point(|iam| iam.allocation_unit_id < allocation_unit_id);
        let end = start
            + self.iam_pages[start..]
                .partition_point(|iam| iam.allocation_unit_id <= allocation_unit_id);
        &self.iam_pages[start..end]
    }

    /// Return `true` if at least one parsed `IAM` page covers `allocation_unit_id`.
    #[must_use]
    pub fn has_iam_for_au(&self, allocation_unit_id: u64) -> bool {
        self.iam_pages
            .binary_search_by_key(&allocation_unit_id, |iam| iam.allocation_unit_id)
            .is_ok()
    }

    /// Drop page offsets of pages that do not hold rows or LOB data of `relevant_aus`.
    pub(crate) fn retain_page_offsets_for_aus(&mut self, relevant_aus: &HashSet<u64>) {
        self.page_runs.retain(|run| {
            run.data_or_lob_au
                .is_some_and(|au| relevant_aus.contains(&au))
        });
        self.page_runs.shrink_to_fit();
    }

    /// Whether the copy of `pid` at `mtf_offset` holds current data of `allocation_unit_id`.
    ///
    /// Backups also contain pages that were freed and pages that are copied again later. Their
    /// headers still name the old owner, so decoding them would bring back deleted rows or repeat
    /// live ones. A page is live if it is the last copy in the stream, `PFS` marks it as allocated,
    /// and an `IAM` page of the allocation unit owns it. Freeing a whole extent only updates the
    /// `IAM` page, so `PFS` alone is not enough.
    ///
    /// Allocation units without any `IAM` page skip the ownership check, matching the `PFS`
    /// fallback in [`PfsMap::is_allocated`].
    #[must_use]
    pub(crate) fn is_live_page(
        &self,
        allocation_unit_id: u64,
        pid: PageId,
        mtf_offset: u64,
    ) -> bool {
        if self.page_mtf_offset(pid) != Some(mtf_offset) || !self.pfs_map.is_allocated(pid) {
            return false;
        }
        let iam_pages = self.iam_pages_for_au(allocation_unit_id);
        if iam_pages.is_empty() {
            return true;
        }
        if self
            .single_page_slots
            .binary_search(&(allocation_unit_id, pid))
            .is_ok()
        {
            return true;
        }
        let Some(ext) = pid.extent_id() else {
            return false;
        };
        iam_pages_covering_extent(iam_pages, pid.file_id, ext)
            .iter()
            .any(|iam| iam.allocated_extents.binary_search(&ext).is_ok())
    }

    /// Look up the uncompressed MTF byte offset for `pid` via binary search.
    #[must_use]
    pub fn page_mtf_offset(&self, pid: PageId) -> Option<u64> {
        let idx = self
            .page_runs
            .partition_point(|run| run.start <= pid)
            .checked_sub(1)?;
        let run = self.page_runs.get(idx)?;
        if run.start.file_id != pid.file_id {
            return None;
        }
        let page_id = i64::from(pid.page_id);
        run.clamp(page_id, page_id + 1).map(|page| page.mtf_offset)
    }

    /// Iterate over `(PageId, mtf_offset)` entries with `lower <= pid < upper` in page order.
    pub fn page_mtf_offsets_in_range(
        &self,
        lower: PageId,
        upper: PageId,
    ) -> impl Iterator<Item = (PageId, u64)> + '_ {
        // The run before the first one starting at or after `lower` may still cover it.
        let first = self
            .page_runs
            .partition_point(|run| run.start < lower)
            .saturating_sub(1);
        self.page_runs
            .get(first..)
            .unwrap_or(&[])
            .iter()
            .take_while(move |run| run.start < upper)
            .filter_map(move |run| {
                let from = match run.start.file_id.cmp(&lower.file_id) {
                    Ordering::Less => return None,
                    Ordering::Equal => i64::from(lower.page_id),
                    Ordering::Greater => i64::MIN,
                };
                let to = if run.start.file_id == upper.file_id {
                    i64::from(upper.page_id)
                } else {
                    i64::MAX
                };
                run.clamp(from, to)
            })
            .flat_map(PageRun::iter)
    }

    /// Return all indexed `(PageId, mtf_offset)` pairs in ascending [`PageId`] order.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn page_mtf_offsets(&self) -> Vec<(PageId, u64)> {
        self.page_runs
            .iter()
            .copied()
            .flat_map(PageRun::iter)
            .collect()
    }

    /// Build the target [`PageSet`] for `target_aus` using this index's IAM and PFS maps.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn page_set_for_aus(&self, target_aus: &HashSet<u64>) -> PageSet {
        let mut page_set = PageSet::default();
        for &au in target_aus {
            for iam in self.iam_pages_for_au(au) {
                page_set.extend_from_iam_page(iam, &self.pfs_map);
            }
        }
        page_set
    }

    /// Traverse all `IAM` pages belonging to `target_aus`, invoking `on_single_page` for each
    /// PFS-allocated single-page slot with a valid `u16` file ID and extent ID, and
    /// `on_allocated_extents` for each `IAM` page with a positive `u16` start-page file ID.
    fn visit_iam_allocations<Acc, FSingle, FExtents>(
        &self,
        target_aus: &HashSet<u64>,
        acc: &mut Acc,
        mut on_single_page: FSingle,
        mut on_allocated_extents: FExtents,
    ) where
        FSingle: FnMut(&mut Acc, PageId, u16, u64),
        FExtents: FnMut(&mut Acc, i16, u16, &[u64]),
    {
        for &au in target_aus {
            for iam in self.iam_pages_for_au(au) {
                for &single in &iam.single_page_slots {
                    if self.pfs_map.is_allocated(single)
                        && let Ok(fid_u16) = u16::try_from(single.file_id)
                        && let Some(ext) = single.extent_id()
                    {
                        on_single_page(acc, single, fid_u16, ext);
                    }
                }
                let fid = iam.start_page.file_id;
                if fid <= 0 {
                    continue;
                }
                let Ok(fid_u16) = u16::try_from(fid) else {
                    continue;
                };
                on_allocated_extents(acc, fid, fid_u16, &iam.allocated_extents);
            }
        }
    }

    /// Coalesce allocated extents for `target_aus` directly from `iam_pages` and `pfs_map` into
    /// deterministic contiguous [`ExtentRange`]s per database file, splitting any range exceeding
    /// `max_extents_per_partition` extents, without materializing a `PageSet`.
    #[must_use]
    pub fn extent_ranges_for_aus(
        &self,
        target_aus: &HashSet<u64>,
        max_extents_per_partition: u64,
    ) -> Vec<ExtentRange> {
        let cap = max_extents_per_partition.max(1);
        let mut extents: Vec<(u16, u64)> = Vec::new();

        self.visit_iam_allocations(
            target_aus,
            &mut extents,
            |extents, _single, fid_u16, ext| {
                extents.push((fid_u16, ext));
            },
            |extents, fid, fid_u16, allocated_extents| {
                extents.reserve(allocated_extents.len());
                for &ext in allocated_extents {
                    if self.pfs_map.extent_has_allocated_page(fid, ext) {
                        extents.push((fid_u16, ext));
                    }
                }
            },
        );

        extents.sort_unstable();
        extents.dedup();

        let mut ranges = Vec::new();
        let mut cur: Option<ExtentRange> = None;
        for (file_id, ext) in extents {
            push_coalesced_extent(&mut ranges, &mut cur, file_id, ext, cap);
        }
        if let Some(r) = cur {
            ranges.push(r);
        }
        ranges
    }

    /// Coalesce allocated extents and count the exact number of distinct PFS-allocated pages for
    /// `target_aus` in a single pass over the matching `IAM` pages and `PFS` intervals.
    #[must_use]
    pub fn extent_ranges_and_page_count_for_aus(
        &self,
        target_aus: &HashSet<u64>,
        max_extents_per_partition: u64,
    ) -> (Vec<ExtentRange>, usize) {
        let cap = max_extents_per_partition.max(1);
        let mut masks: Vec<(u16, u64, u8)> = Vec::new();

        self.visit_iam_allocations(
            target_aus,
            &mut masks,
            |masks, single, fid_u16, ext| {
                let bit = single.page_id % PAGES_PER_EXTENT;
                masks.push((fid_u16, ext, 1u8 << bit));
            },
            |masks, fid, fid_u16, allocated_extents| {
                masks.reserve(allocated_extents.len());
                for &ext in allocated_extents {
                    let mask = self.pfs_map.extent_allocated_mask(fid, ext);
                    if mask != 0 {
                        masks.push((fid_u16, ext, mask));
                    }
                }
            },
        );

        if masks.is_empty() {
            return (Vec::new(), 0);
        }
        masks.sort_unstable_by_key(|&(fid, ext, _)| (fid, ext));

        let mut ranges = Vec::new();
        let mut cur_range: Option<ExtentRange> = None;
        let mut total_pages = 0usize;
        let mut cur_fid = masks[0].0;
        let mut cur_ext = masks[0].1;
        let mut cur_mask = masks[0].2;

        for &(fid, ext, mask) in &masks[1..] {
            if fid == cur_fid && ext == cur_ext {
                cur_mask |= mask;
            } else {
                total_pages =
                    total_pages.saturating_add(usize::try_from(cur_mask.count_ones()).unwrap_or(0));
                push_coalesced_extent(&mut ranges, &mut cur_range, cur_fid, cur_ext, cap);
                cur_fid = fid;
                cur_ext = ext;
                cur_mask = mask;
            }
        }
        total_pages =
            total_pages.saturating_add(usize::try_from(cur_mask.count_ones()).unwrap_or(0));
        push_coalesced_extent(&mut ranges, &mut cur_range, cur_fid, cur_ext, cap);
        if let Some(r) = cur_range {
            ranges.push(r);
        }
        (ranges, total_pages)
    }

    /// Count the exact number of distinct PFS-allocated pages owned by `target_aus` without
    /// materializing a [`PageSet`].
    #[cfg(test)]
    #[must_use]
    pub(crate) fn allocated_page_count_for_aus(&self, target_aus: &HashSet<u64>) -> usize {
        self.extent_ranges_and_page_count_for_aus(target_aus, u64::MAX)
            .1
    }

    /// Resolve the sorted, deduplicated list of compressed container chunk indices overlapping
    /// all pages inside `[start_extent, end_extent)` of `file_id`, checking `cancel`
    /// cooperatively while scanning pages.
    ///
    /// # Errors
    /// Returns [`CoreError::Cancelled`] if `cancel` is triggered while scanning pages.
    pub fn chunks_for_extent_range_cancellable(
        &self,
        container: &BakContainer,
        range: ExtentRange,
        cancel: Option<&CancellationToken>,
    ) -> Result<Vec<usize>, CoreError> {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(CoreError::Cancelled);
        }
        let Ok(fid_i16) = i16::try_from(range.file_id) else {
            return Ok(Vec::new());
        };
        let Ok(start_pid) = i32::try_from(range.start_extent.saturating_mul(8)) else {
            return Ok(Vec::new());
        };
        let end_pid = i32::try_from(range.end_extent.saturating_mul(8)).unwrap_or(i32::MAX);

        let lower = PageId::new(fid_i16, start_pid);
        let upper = PageId::new(fid_i16, end_pid);

        let mut chunks: Vec<usize> = Vec::new();
        let mut is_sorted_and_unique = true;
        let mut last_chunk_idx: Option<usize> = None;

        for (pid, mtf_off) in self.page_mtf_offsets_in_range(lower, upper) {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Err(CoreError::Cancelled);
            }
            if pid.file_id != fid_i16 {
                break;
            }

            let overlapping =
                chunk_range_overlapping_page_with_hint(container, mtf_off, last_chunk_idx);
            let Some(chunk_range) = overlapping else {
                continue;
            };
            last_chunk_idx = Some(chunk_range.end - 1);

            for c_idx in chunk_range {
                if let Some(&prev) = chunks.last() {
                    if prev == c_idx {
                        continue;
                    }
                    if prev > c_idx {
                        is_sorted_and_unique = false;
                    }
                }
                chunks.push(c_idx);
            }
        }

        if !is_sorted_and_unique {
            chunks.sort_unstable();
            chunks.dedup();
        }

        Ok(chunks)
    }
}

/// Statistics describing how many compressed chunks and bytes were read in selective mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SelectiveReadStats {
    /// Total chunks indexed in the `MSSQLBAK` v2 container.
    pub total_chunks: usize,
    /// Number of chunks actually decompressed for the target selection.
    pub chunks_decompressed: usize,
    /// Total compressed payload bytes read for the target chunks.
    pub compressed_bytes_read: u64,
    /// Total compressed payload bytes across all chunks in the container.
    pub total_compressed_bytes: u64,
}

#[cfg(any(test, feature = "test-support"))]
impl SelectiveReadStats {
    /// Fraction of container chunks decompressed (`chunks_decompressed / total_chunks`).
    #[must_use]
    #[expect(clippy::cast_precision_loss)]
    pub fn chunk_fraction(&self) -> f64 {
        if self.total_chunks == 0 {
            0.0
        } else {
            self.chunks_decompressed as f64 / self.total_chunks as f64
        }
    }

    /// Fraction of container compressed bytes read (`compressed_bytes_read / total_compressed_bytes`).
    #[must_use]
    #[expect(clippy::cast_precision_loss)]
    pub fn byte_fraction(&self) -> f64 {
        if self.total_compressed_bytes == 0 {
            0.0
        } else {
            self.compressed_bytes_read as f64 / self.total_compressed_bytes as f64
        }
    }
}

/// Locate the compressed chunk index containing `target_mtf_offset` via direct binary search
/// over `container.chunks` (`O(log C)` independent of `container.seek_index` size or ordering).
#[must_use]
pub fn locate_chunk_via_seek_index(
    container: &BakContainer,
    target_mtf_offset: u64,
) -> Option<usize> {
    if container.chunks.is_empty() {
        return None;
    }

    let idx = container.chunks.partition_point(|c| {
        let end = c
            .uncompressed_offset
            .saturating_add(u64::try_from(c.uncompressed_len).unwrap_or(0));
        end <= target_mtf_offset
    });
    let chunk = container.chunks.get(idx)?;
    let end = chunk
        .uncompressed_offset
        .saturating_add(u64::try_from(chunk.uncompressed_len).unwrap_or(0));
    if target_mtf_offset >= chunk.uncompressed_offset && target_mtf_offset < end {
        Some(idx)
    } else {
        None
    }
}

/// Check whether `offset` lies within `container.chunks[idx]` and, if so, return the contiguous
/// half-open chunk index range overlapping `[offset .. offset + PAGE_SIZE)`.
#[inline]
fn try_chunk_range_at(
    container: &BakContainer,
    idx: usize,
    page_mtf_offset: u64,
) -> Option<Range<usize>> {
    let chunk = container.chunks.get(idx)?;
    let chunk_end = chunk
        .uncompressed_offset
        .saturating_add(u64::try_from(chunk.uncompressed_len).unwrap_or(0));
    if page_mtf_offset < chunk.uncompressed_offset || page_mtf_offset >= chunk_end {
        return None;
    }
    let page_end = page_mtf_offset.saturating_add(PAGE_SIZE as u64);
    if page_end <= chunk_end {
        return Some(idx..idx + 1);
    }
    let mut end = idx + 1;
    while let Some(next_chunk) = container.chunks.get(end) {
        if next_chunk.uncompressed_offset >= page_end {
            break;
        }
        end += 1;
    }
    Some(idx..end)
}

/// Resolve the overlapping chunk range using `hint_idx` (and `hint_idx + 1`) as an O(1) fast path
/// before falling back to binary search via [`chunk_range_overlapping_page`].
#[inline]
#[must_use]
pub(crate) fn chunk_range_overlapping_page_with_hint(
    container: &BakContainer,
    page_mtf_offset: u64,
    hint_idx: Option<usize>,
) -> Option<Range<usize>> {
    if let Some(idx) = hint_idx {
        if let Some(range) = try_chunk_range_at(container, idx, page_mtf_offset) {
            return Some(range);
        }
        if let Some(range) = try_chunk_range_at(container, idx + 1, page_mtf_offset) {
            return Some(range);
        }
    }
    chunk_range_overlapping_page(container, page_mtf_offset)
}

/// Return the contiguous half-open range of compressed chunk indices overlapping the 8 KiB page
/// at `[page_mtf_offset .. page_mtf_offset + PAGE_SIZE)`, or `None` if no chunk covers
/// `page_mtf_offset`.
#[must_use]
pub fn chunk_range_overlapping_page(
    container: &BakContainer,
    page_mtf_offset: u64,
) -> Option<Range<usize>> {
    let first = locate_chunk_via_seek_index(container, page_mtf_offset)?;
    let page_end = page_mtf_offset.saturating_add(PAGE_SIZE as u64);
    let mut end = first + 1;
    while let Some(chunk) = container.chunks.get(end) {
        if chunk.uncompressed_offset >= page_end {
            break;
        }
        end += 1;
    }
    Some(first..end)
}

/// Return all compressed chunk indices overlapping the 8 KiB page at
/// `[page_mtf_offset .. page_mtf_offset + PAGE_SIZE)`.
#[cfg(any(test, feature = "test-support"))]
#[must_use]
pub fn chunks_overlapping_page(container: &BakContainer, page_mtf_offset: u64) -> Vec<usize> {
    chunk_range_overlapping_page(container, page_mtf_offset).map_or_default(Iterator::collect)
}

/// A contiguous run of selectively decompressed MTF bytes starting at `uncompressed_offset`.
#[derive(Debug)]
pub struct DecompressedChunkRun {
    /// Starting logical offset in the uncompressed MTF stream.
    pub uncompressed_offset: u64,
    /// Decompressed bytes covering one or more contiguous chunks.
    pub bytes: Vec<u8>,
    /// Held budget permit for `bytes`, released on drop.
    permit: Option<BudgetPermit>,
}

impl DecompressedChunkRun {
    /// Bytes reserved in [`unbak_core::ByteBudget`] by this run's permit (`0` if unbudgeted).
    #[must_use]
    pub fn permit_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }
}

/// Pre-computed budget and run plan for selectively decompressing a set of `MSSQLBAK` v2 chunks.
#[derive(Debug, Clone)]
pub(crate) struct SelectedChunksPlan {
    pub(crate) runs: Vec<(usize, usize)>,
    pub(crate) unique_count: usize,
    pub(crate) total_uncomp: usize,
    pub(crate) comp_scratch_bytes: usize,
    pub(crate) scratch_bytes: usize,
    pub(crate) total_compressed_bytes: u64,
}

impl SelectedChunksPlan {
    /// Total peak `ByteBudget` bytes required (`total_uncomp + scratch_bytes`).
    pub(crate) fn peak_bytes(&self) -> BakResult<usize> {
        self.total_uncomp
            .checked_add(self.scratch_bytes)
            .ok_or(BakError::Overflow {
                context: "selective_peak_bytes",
            })
    }
}

/// Maximum number of pooled run buffers retained across selective v2 windows.
const MAX_POOLED_RUN_BUFFERS: usize = 32;

/// Reusable decoders and `ByteBudget`-accounted compressed-read scratch and pooled run buffers
/// for selective `MSSQLBAK` v2 chunk decompression across streaming windows.
///
/// Fields are ordered so `comp_scratch` and `run_buf_pool` drop before `scratch_permit` releases
/// bytes back to `ByteBudget`.
pub(crate) struct SelectiveDecompressScratch {
    comp_scratch: Vec<u8>,
    run_buf_pool: Vec<Vec<u8>>,
    xpress_decoder: XpressHuffmanDecoder,
    zstd_decoder: Option<ZstdChunkDecoder>,
    scratch_permit: Option<BudgetPermit>,
}

impl SelectiveDecompressScratch {
    pub(crate) fn new() -> Self {
        Self {
            comp_scratch: Vec::new(),
            run_buf_pool: Vec::new(),
            xpress_decoder: XpressHuffmanDecoder::new(),
            zstd_decoder: None,
            scratch_permit: None,
        }
    }

    /// Release all scratch and pooled run buffers and any retained `ByteBudget` scratch permit
    /// while keeping the XPRESS and ZSTD decoders warm for subsequent windows.
    pub(crate) fn release_scratch_buffers(&mut self) {
        self.comp_scratch = Vec::new();
        self.run_buf_pool = Vec::new();
        self.scratch_permit = None;
    }

    /// Ensure the compressed-read scratch buffer has at least `comp_bytes` capacity without
    /// shrinking existing heap allocations, clearing any prior window bytes.
    pub(crate) fn ensure_capacity(&mut self, comp_bytes: usize) {
        self.comp_scratch.clear();
        if self.comp_scratch.capacity() < comp_bytes {
            self.comp_scratch.reserve_exact(comp_bytes);
        }
    }

    #[must_use]
    pub(crate) fn comp_scratch_capacity(&self) -> usize {
        self.comp_scratch.capacity()
    }

    #[must_use]
    pub(crate) fn run_buf_pool_capacity(&self) -> usize {
        self.run_buf_pool
            .iter()
            .map(Vec::capacity)
            .fold(0usize, usize::saturating_add)
    }

    #[must_use]
    pub(crate) fn scratch_capacity_bytes(&self) -> usize {
        self.comp_scratch
            .capacity()
            .saturating_add(self.run_buf_pool_capacity())
    }

    #[must_use]
    pub(crate) fn permit_bytes(&self) -> usize {
        self.scratch_permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    pub(crate) fn take_scratch_permit(&mut self) -> Option<BudgetPermit> {
        self.scratch_permit.take()
    }

    pub(crate) fn set_scratch_permit(&mut self, permit: BudgetPermit) {
        self.scratch_permit = Some(permit);
    }

    /// Drop any pooled run buffers not matched by `plan` (freeing their `Vec<u8>` allocations
    /// before releasing their bytes from `scratch_permit`) and return the exact combined capacity
    /// of active run buffers required for `plan`.
    pub(crate) fn trim_unused_and_plan_run_bytes(
        &mut self,
        container: &BakContainer,
        plan: &SelectedChunksPlan,
    ) -> BakResult<usize> {
        let pool_len = self.run_buf_pool.len().min(MAX_POOLED_RUN_BUFFERS);
        let mut used = [false; MAX_POOLED_RUN_BUFFERS];
        let mut total = 0usize;

        for &(start, end) in &plan.runs {
            let slice = container
                .chunks
                .get(start..end)
                .ok_or(BakError::InvalidContainer {
                    offset: 0,
                    detail: "selective chunk run out of bounds",
                })?;
            let mut run_uncomp = 0usize;
            for c in slice {
                run_uncomp =
                    run_uncomp
                        .checked_add(c.uncompressed_len)
                        .ok_or(BakError::Overflow {
                            context: "selective_run_uncomp_len",
                        })?;
            }
            let mut best_idx: Option<usize> = None;
            let mut best_cap = usize::MAX;
            for (idx, buf) in self.run_buf_pool.iter().take(pool_len).enumerate() {
                let cap = buf.capacity();
                if !used[idx] && cap >= run_uncomp && cap < best_cap {
                    best_idx = Some(idx);
                    best_cap = cap;
                }
            }
            if let Some(idx) = best_idx {
                used[idx] = true;
                total = total.checked_add(best_cap).ok_or(BakError::Overflow {
                    context: "selective_planned_run_pool_bytes",
                })?;
            } else {
                total = total.checked_add(run_uncomp).ok_or(BakError::Overflow {
                    context: "selective_planned_run_pool_bytes",
                })?;
            }
        }

        let mut released_bytes = 0usize;
        let mut idx = 0usize;
        self.run_buf_pool.retain(|buf| {
            let keep = idx < MAX_POOLED_RUN_BUFFERS && used[idx];
            if !keep {
                released_bytes = released_bytes.saturating_add(buf.capacity());
            }
            idx += 1;
            keep
        });
        if released_bytes > 0
            && let Some(permit) = self.scratch_permit.as_mut()
        {
            let release = released_bytes.min(permit.bytes());
            if release == permit.bytes() {
                self.scratch_permit = None;
            } else if release > 0 {
                permit.release(release).map_err(BakError::Core)?;
            }
        }
        Ok(total)
    }

    /// Take the smallest pooled run buffer with capacity `>= min_capacity`, or allocate a fresh
    /// buffer with `min_capacity`.
    fn take_run_buf(&mut self, min_capacity: usize) -> Vec<u8> {
        let mut best_idx: Option<usize> = None;
        let mut best_cap = usize::MAX;
        for (idx, buf) in self.run_buf_pool.iter().enumerate() {
            let cap = buf.capacity();
            if cap >= min_capacity && cap < best_cap {
                best_idx = Some(idx);
                best_cap = cap;
            }
        }
        if let Some(idx) = best_idx {
            let mut buf = self.run_buf_pool.swap_remove(idx);
            buf.clear();
            buf
        } else {
            Vec::with_capacity(min_capacity)
        }
    }

    /// Recycle finished window run buffers into `self.run_buf_pool` up to `max_pool_bytes`
    /// total retained capacity, merging each retained run's `BudgetPermit` into `scratch_permit`.
    /// Any run that exceeds the cap drops its `Vec<u8>` before releasing its `BudgetPermit`.
    pub(crate) fn recycle_runs(&mut self, runs: Vec<DecompressedChunkRun>, max_pool_bytes: usize) {
        let mut pooled_bytes = self.run_buf_pool_capacity();
        for DecompressedChunkRun {
            mut bytes, permit, ..
        } in runs
        {
            bytes.clear();
            let cap = bytes.capacity();
            let fits_cap = cap > 0
                && self.run_buf_pool.len() < MAX_POOLED_RUN_BUFFERS
                && pooled_bytes
                    .checked_add(cap)
                    .is_some_and(|next| next <= max_pool_bytes);
            let budget_compatible = self.scratch_permit.is_none() || permit.is_some();
            if fits_cap && budget_compatible {
                if let Some(run_permit) = permit {
                    if let Some(existing) = self.scratch_permit.as_mut() {
                        if existing.merge(run_permit).is_err() {
                            drop(bytes);
                            continue;
                        }
                    } else {
                        self.scratch_permit = Some(run_permit);
                    }
                }
                self.run_buf_pool.push(bytes);
                pooled_bytes = pooled_bytes.saturating_add(cap);
            } else {
                drop(bytes);
                drop(permit);
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn comp_scratch_ptr(&self) -> *const u8 {
        self.comp_scratch.as_ptr()
    }

    #[cfg(test)]
    pub(crate) fn run_buf_pool_len(&self) -> usize {
        self.run_buf_pool.len()
    }

    #[cfg(test)]
    pub(crate) fn has_zstd_decoder(&self) -> bool {
        self.zstd_decoder.is_some()
    }
}

/// Compute exact `ByteBudget` requirements for pre-merged, sorted, disjoint half-open chunk runs
/// `(start, end)` without cloning or re-sorting chunk indices.
pub(crate) fn plan_selected_chunk_runs(
    container: &BakContainer,
    runs: Vec<(usize, usize)>,
    max_output_bytes: usize,
    budget_capacity: Option<usize>,
    total_compressed_bytes: u64,
) -> BakResult<SelectedChunksPlan> {
    if runs.is_empty() {
        return Ok(SelectedChunksPlan {
            runs,
            unique_count: 0,
            total_uncomp: 0,
            comp_scratch_bytes: 0,
            scratch_bytes: 0,
            total_compressed_bytes,
        });
    }

    let mut unique_count = 0usize;
    let mut total_uncomp = 0usize;

    for &(start, end) in &runs {
        let slice = container
            .chunks
            .get(start..end)
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "selective chunk run out of bounds",
            })?;
        unique_count = unique_count
            .checked_add(slice.len())
            .ok_or(BakError::Overflow {
                context: "selective_unique_chunk_count",
            })?;
        for c in slice {
            total_uncomp =
                total_uncomp
                    .checked_add(c.uncompressed_len)
                    .ok_or(BakError::Overflow {
                        context: "selective_cumulative_uncomp",
                    })?;
            if total_uncomp > max_output_bytes {
                return Err(BakError::DecompressionBomb {
                    context: "selective_decompress_total",
                    actual: total_uncomp,
                    limit: max_output_bytes,
                });
            }
        }
    }

    let span_cap = match budget_capacity {
        Some(cap) => cap
            .saturating_sub(total_uncomp)
            .min(DEFAULT_COALESCED_CHUNK_SPAN_BYTES),
        None => DEFAULT_COALESCED_CHUNK_SPAN_BYTES,
    };
    let mut comp_scratch_bytes = 0usize;
    for &(start, end) in &runs {
        let slice = container
            .chunks
            .get(start..end)
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "selective chunk run out of bounds",
            })?;
        let run_comp_scratch = coalesced_chunk_scratch_bytes(slice, span_cap)?;
        comp_scratch_bytes = comp_scratch_bytes.max(run_comp_scratch);
    }

    Ok(SelectedChunksPlan {
        runs,
        unique_count,
        total_uncomp,
        comp_scratch_bytes,
        scratch_bytes: comp_scratch_bytes,
        total_compressed_bytes,
    })
}

/// Compute contiguous chunk runs and exact `ByteBudget` requirements for strictly increasing
/// (already sorted and deduplicated) `sorted_unique_chunks` without cloning or re-sorting.
#[cfg(any(test, feature = "test-support"))]
pub(crate) fn plan_selected_sorted_chunks(
    container: &BakContainer,
    sorted_unique_chunks: &[usize],
    max_output_bytes: usize,
    budget_capacity: Option<usize>,
    total_compressed_bytes: u64,
) -> BakResult<SelectedChunksPlan> {
    debug_assert!(
        sorted_unique_chunks.is_sorted_by(|a, b| a < b),
        "plan_selected_sorted_chunks requires strictly increasing unique chunk indices"
    );
    let runs = merge_contiguous_chunk_runs(sorted_unique_chunks)?;
    plan_selected_chunk_runs(
        container,
        runs,
        max_output_bytes,
        budget_capacity,
        total_compressed_bytes,
    )
}

/// Compute the deduplicated contiguous chunk runs and exact `ByteBudget` requirements for
/// `chunk_indices` without performing any I/O.
#[cfg(any(test, feature = "test-support"))]
pub(crate) fn plan_selected_chunks(
    container: &BakContainer,
    chunk_indices: &[usize],
    max_output_bytes: usize,
    budget_capacity: Option<usize>,
    total_compressed_bytes: u64,
) -> BakResult<SelectedChunksPlan> {
    let mut unique: Vec<usize> = chunk_indices.to_vec();
    unique.sort_unstable();
    unique.dedup();
    plan_selected_sorted_chunks(
        container,
        &unique,
        max_output_bytes,
        budget_capacity,
        total_compressed_bytes,
    )
}

/// Decompress a pre-planned set of chunks using a caller-held [`BudgetPermit`] (containing at least
/// `plan.peak_bytes()` plus any retained/pooled buffer headroom), splitting each run's permit off
/// `permit` without calling `ByteBudget::acquire`.
pub(crate) fn decompress_selected_chunks_with_permit<R: BakReadAt + ?Sized>(
    reader: &R,
    container: &BakContainer,
    plan: &SelectedChunksPlan,
    scratch: &mut SelectiveDecompressScratch,
    mut permit: Option<&mut BudgetPermit>,
    cancel: Option<&CancellationToken>,
) -> BakResult<(Vec<DecompressedChunkRun>, SelectiveReadStats)> {
    if plan.runs.is_empty() {
        return Ok((
            Vec::new(),
            SelectiveReadStats {
                total_chunks: container.chunks.len(),
                chunks_decompressed: 0,
                compressed_bytes_read: 0,
                total_compressed_bytes: plan.total_compressed_bytes,
            },
        ));
    }

    scratch.ensure_capacity(plan.comp_scratch_bytes);
    let mut out_runs = Vec::with_capacity(plan.runs.len());
    let mut compressed_bytes_read = 0u64;

    for &(start, end) in &plan.runs {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Err(BakError::Core(CoreError::Cancelled));
        }
        let slice = container
            .chunks
            .get(start..end)
            .ok_or(BakError::InvalidContainer {
                offset: 0,
                detail: "selective chunk run out of bounds",
            })?;
        let first_chunk = slice.first().ok_or(BakError::InvalidContainer {
            offset: 0,
            detail: "empty selective chunk run",
        })?;
        let mut run_uncomp = 0usize;
        for c in slice {
            run_uncomp = run_uncomp
                .checked_add(c.uncompressed_len)
                .ok_or(BakError::Overflow {
                    context: "selective_run_uncomp_len",
                })?;
            compressed_bytes_read =
                compressed_bytes_read.saturating_add(u64::try_from(c.payload_len).unwrap_or(0));
        }

        let mut buf = scratch.take_run_buf(run_uncomp);
        let permit_bytes = buf.capacity().max(run_uncomp);
        let run_permit = if let Some(p) = permit.as_deref_mut() {
            Some(p.split(permit_bytes)?)
        } else {
            None
        };

        container.decompress_chunk_range_from_reader_with_cap(
            reader,
            start,
            end,
            run_uncomp,
            plan.comp_scratch_bytes,
            &mut scratch.xpress_decoder,
            &mut scratch.zstd_decoder,
            &mut scratch.comp_scratch,
            &mut buf,
            cancel,
        )?;

        out_runs.push(DecompressedChunkRun {
            uncompressed_offset: first_chunk.uncompressed_offset,
            bytes: buf,
            permit: run_permit,
        });
    }

    // Clear logical contents while retaining heap capacity for subsequent windows.
    scratch.comp_scratch.clear();

    let stats = SelectiveReadStats {
        total_chunks: container.chunks.len(),
        chunks_decompressed: plan.unique_count,
        compressed_bytes_read,
        total_compressed_bytes: plan.total_compressed_bytes,
    };

    Ok((out_runs, stats))
}

/// Metrics returned by [`bench_plan_and_decompress_windows`] for multi-window selective v2
/// planning and decompression benchmarks.
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug, Clone, Copy)]
pub struct SelectiveWindowBenchMetrics {
    /// Total chunks planned and decompressed across all windows.
    pub chunks_decompressed: usize,
    /// Total compressed bytes read across all windows.
    pub compressed_bytes_read: u64,
    /// Last reported `total_compressed_bytes`.
    pub total_compressed_bytes: u64,
    /// Number of scratch buffer allocations across all windows.
    pub scratch_allocations: usize,
    /// Number of run buffer allocations across all windows.
    pub run_buffer_allocations: usize,
}

/// Plan and decompress `windows` against `container` and `reader`, optionally repeating
/// `shrink_steps_per_window` extra planning passes per window to model tight-budget shrinking.
///
/// # Errors
/// Returns any [`BakError`] produced by selective planning or chunk decompression.
#[cfg(any(test, feature = "test-support"))]
pub fn bench_plan_and_decompress_windows<R: BakReadAt + ?Sized>(
    reader: &R,
    container: &BakContainer,
    windows: &[Vec<usize>],
    max_output_bytes: usize,
    budget_capacity: Option<usize>,
    shrink_steps_per_window: usize,
) -> BakResult<SelectiveWindowBenchMetrics> {
    let cached_total_compressed: u64 = container
        .chunks
        .iter()
        .filter(|c| c.kind != ChunkKind::Sfmb)
        .map(|c| u64::try_from(c.payload_len).unwrap_or(0))
        .fold(0u64, u64::saturating_add);

    let mut scratch = SelectiveDecompressScratch::new();
    let mut prev_comp: Option<(*const u8, usize)> = None;
    let mut seen_run_bufs: Vec<(*const u8, usize)> = Vec::new();
    let mut chunks_decompressed = 0usize;
    let mut compressed_bytes_read = 0u64;
    let mut total_compressed_bytes = 0u64;
    let mut scratch_allocations = 0usize;
    let mut run_buffer_allocations = 0usize;

    let plan_window = |chunks: &[usize]| {
        if chunks.is_sorted_by(|a, b| a < b) {
            plan_selected_sorted_chunks(
                container,
                chunks,
                max_output_bytes,
                budget_capacity,
                cached_total_compressed,
            )
        } else {
            plan_selected_chunks(
                container,
                chunks,
                max_output_bytes,
                budget_capacity,
                cached_total_compressed,
            )
        }
    };

    for window in windows {
        let mut plan = plan_window(window)?;
        for step in 1..=shrink_steps_per_window {
            let trimmed_len = window.len().saturating_sub(step).max(1);
            if let Some(sub) = window.get(..trimmed_len) {
                plan = plan_window(sub)?;
            }
        }
        let (runs, stats) = decompress_selected_chunks_with_permit(
            reader,
            container,
            &plan,
            &mut scratch,
            None,
            None,
        )?;
        for run in &runs {
            let run_buf_key = (run.bytes.as_ptr(), run.bytes.capacity());
            if run_buf_key.1 > 0 && !seen_run_bufs.contains(&run_buf_key) {
                run_buffer_allocations += 1;
                seen_run_bufs.push(run_buf_key);
            }
        }
        std::hint::black_box(&runs);
        scratch.recycle_runs(runs, max_output_bytes);
        chunks_decompressed = chunks_decompressed.saturating_add(stats.chunks_decompressed);
        compressed_bytes_read = compressed_bytes_read.saturating_add(stats.compressed_bytes_read);
        total_compressed_bytes = stats.total_compressed_bytes;

        let comp_state = (
            scratch.comp_scratch.as_ptr(),
            scratch.comp_scratch.capacity(),
        );
        if comp_state.1 > 0 && prev_comp != Some(comp_state) {
            scratch_allocations += 1;
            prev_comp = Some(comp_state);
        }
    }

    Ok(SelectiveWindowBenchMetrics {
        chunks_decompressed,
        compressed_bytes_read,
        total_compressed_bytes,
        scratch_allocations,
        run_buffer_allocations,
    })
}

#[cfg(any(test, feature = "test-support"))]
fn merge_contiguous_chunk_runs(sorted_unique: &[usize]) -> BakResult<Vec<(usize, usize)>> {
    let Some((&first, rest)) = sorted_unique.split_first() else {
        return Ok(Vec::new());
    };
    let mut runs: Vec<(usize, usize)> = Vec::new();
    let mut run_start = first;
    let mut run_end = run_start.checked_add(1).ok_or(BakError::Overflow {
        context: "selective_run_end",
    })?;
    for &idx in rest {
        if idx == run_end {
            run_end = idx.checked_add(1).ok_or(BakError::Overflow {
                context: "selective_run_extend",
            })?;
        } else {
            runs.push((run_start, run_end));
            run_start = idx;
            run_end = idx.checked_add(1).ok_or(BakError::Overflow {
                context: "selective_run_new",
            })?;
        }
    }
    runs.push((run_start, run_end));
    Ok(runs)
}

/// Locate the `(run_idx, byte_offset)` of an 8 KiB SQL Server page at logical `page_mtf_offset`
/// within selectively decompressed [`DecompressedChunkRun`]s (sorted by `uncompressed_offset`).
#[must_use]
pub(crate) fn locate_page_in_runs(
    runs: &[DecompressedChunkRun],
    page_mtf_offset: u64,
) -> Option<(usize, usize)> {
    let idx = runs.partition_point(|run| {
        let run_len_u64 = u64::try_from(run.bytes.len()).unwrap_or(0);
        run.uncompressed_offset.saturating_add(run_len_u64) <= page_mtf_offset
    });
    let run = runs.get(idx)?;
    let run_len_u64 = u64::try_from(run.bytes.len()).ok()?;
    let run_end = run.uncompressed_offset.checked_add(run_len_u64)?;
    let page_end = page_mtf_offset.checked_add(PAGE_SIZE as u64)?;
    if page_mtf_offset >= run.uncompressed_offset && page_end <= run_end {
        let rel_start = usize::try_from(page_mtf_offset - run.uncompressed_offset).ok()?;
        let rel_end = rel_start.checked_add(PAGE_SIZE)?;
        if rel_end <= run.bytes.len() {
            return Some((idx, rel_start));
        }
    }
    None
}

/// Extract an 8 KiB SQL Server page slice at logical `page_mtf_offset` from selectively
/// decompressed [`DecompressedChunkRun`]s (sorted by `uncompressed_offset`) using binary search.
#[must_use]
pub fn slice_page_from_runs(runs: &[DecompressedChunkRun], page_mtf_offset: u64) -> Option<&[u8]> {
    let (run_idx, rel_start) = locate_page_in_runs(runs, page_mtf_offset)?;
    let rel_end = rel_start.checked_add(PAGE_SIZE)?;
    runs.get(run_idx)?.bytes.get(rel_start..rel_end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn craft_iam_page(
        file_id: i16,
        page_id: i32,
        obj_id: i32,
        index_id: u16,
        start_page: PageId,
        single_slots: &[PageId],
        extents: &[usize],
    ) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 10; // PageType::Iam
        raw[6..8].copy_from_slice(&index_id.to_le_bytes());
        raw[22..24].copy_from_slice(&2u16.to_le_bytes());
        raw[24..28].copy_from_slice(&obj_id.to_le_bytes());
        raw[32..36].copy_from_slice(&page_id.to_le_bytes());
        raw[36..38].copy_from_slice(&file_id.to_le_bytes());

        // Slot 0 @ 96 (94 bytes), Slot 1 @ 190 (4 + 7988 = 7992 bytes).
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        raw[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());

        raw[98..100].copy_from_slice(&94u16.to_le_bytes());
        raw[96 + IAM_START_PAGE_OFFSET..96 + IAM_START_PAGE_OFFSET + 4]
            .copy_from_slice(&start_page.page_id.to_le_bytes());
        raw[96 + IAM_START_PAGE_OFFSET + 4..96 + IAM_START_PAGE_OFFSET + 6]
            .copy_from_slice(&start_page.file_id.to_le_bytes());

        for (i, pid) in single_slots.iter().take(IAM_SINGLE_PAGE_SLOTS).enumerate() {
            let off = 96 + IAM_SINGLE_SLOTS_OFFSET + i * 6;
            raw[off..off + 4].copy_from_slice(&pid.page_id.to_le_bytes());
            raw[off + 4..off + 6].copy_from_slice(&pid.file_id.to_le_bytes());
        }

        // Slot 1 bitmap header
        raw[192..194].copy_from_slice(&7992u16.to_le_bytes());
        for &ext in extents {
            raw[194 + ext / 8] |= 1u8 << (ext % 8);
        }
        raw
    }

    fn craft_pfs_page(file_id: i16, allocated_pages: &[usize]) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 11; // PageType::Pfs
        raw[22..24].copy_from_slice(&1u16.to_le_bytes());
        raw[32..36].copy_from_slice(&1i32.to_le_bytes());
        raw[36..38].copy_from_slice(&file_id.to_le_bytes());
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        raw[98..100].copy_from_slice(&8092u16.to_le_bytes());
        for &p in allocated_pages {
            raw[100 + p] = PFS_FLAG_ALLOCATED;
        }
        raw
    }

    #[test]
    fn parses_iam_and_pfs_and_builds_filtered_page_set_and_extent_ranges() {
        let iam_raw = craft_iam_page(
            1,
            239,
            222,
            256,
            PageId::new(1, 0),
            &[PageId::new(1, 50), PageId::new(1, 51)],
            &[42, 43, 50],
        );
        // Mark page 50 allocated, page 51 UNALLOCATED, and pages 336..338 (extent 42),
        // 344 (extent 43), and 400 (extent 50) allocated in PFS.
        let pfs_raw = craft_pfs_page(1, &[50, 336, 337, 344, 400]);

        let iam = IamPage::parse(&Page::parse(&iam_raw).expect("iam page")).expect("parse iam");
        let pfs = PfsPage::parse(&Page::parse(&pfs_raw).expect("pfs page")).expect("parse pfs");

        assert_eq!(iam.single_page_slots.len(), 2);
        assert_eq!(iam.allocated_extents, vec![42, 43, 50]);
        assert_eq!(pfs.allocated_page_count(), 5);
        assert_eq!(pfs.is_allocated(50), Some(true));
        assert_eq!(pfs.is_allocated(51), Some(false));

        let mut pfs_map = PfsMap::default();
        pfs_map.insert(pfs);

        let target_aus = HashSet::from([iam.allocation_unit_id]);
        let page_set = PageSet::from_iam_and_pfs(&[iam], &pfs_map, &target_aus);

        // Page 51 was filtered out by PFS; 50, 336, 337, 344, 400 remain!
        assert_eq!(page_set.len(), 5);
        assert!(page_set.contains(PageId::new(1, 50)));
        assert!(!page_set.contains(PageId::new(1, 51)));
        assert!(page_set.contains(PageId::new(1, 336)));
        assert!(!page_set.contains(PageId::new(1, 338)));
        assert!(page_set.contains(PageId::new(1, 344)));
        assert!(page_set.contains(PageId::new(1, 400)));

        // Coalesced extent ranges: [6..7) for page 50, [42..44) for extents 42+43, [50..51) for 50.
        let ranges = page_set.extent_ranges(64);
        assert_eq!(
            ranges,
            vec![
                ExtentRange {
                    file_id: 1,
                    start_extent: 6,
                    end_extent: 7
                },
                ExtentRange {
                    file_id: 1,
                    start_extent: 42,
                    end_extent: 44
                },
                ExtentRange {
                    file_id: 1,
                    start_extent: 50,
                    end_extent: 51
                },
            ]
        );
    }

    #[test]
    fn locate_chunk_via_seek_index_handles_non_chunk_aligned_hint() {
        use crate::container::{
            CompressedChunkDesc, CompressionAlgorithm, ContainerFormat, SeekIndexEntry,
        };

        // 4 contiguous 64 KiB chunks covering [0..262144), with a non-chunk-aligned 0x2c
        // seek-index hint at offset 70_000 (strictly inside chunk 1: [65536..131072)).
        let chunks = (0..4usize)
            .map(|i| CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Compressed,
                payload_offset: 0x1e0 + i * 1024,
                payload_len: 1000,
                uncompressed_offset: (i as u64) * 65_536,
                uncompressed_len: 65_536,
            })
            .collect();
        let container = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            },
            chunks,
            seek_index: vec![SeekIndexEntry {
                uncompressed_offset: 70_000,
                compressed_offset: 0x1e0 + 1024,
            }],
            total_uncompressed_bytes: 4 * 65_536,
        };

        // Target 72_000 lies inside chunk 1, after the non-aligned hint 70_000.
        // An off-by-one lower-bound (`uncompressed_offset < hint`) would skip chunk 1 and return None!
        assert_eq!(locate_chunk_via_seek_index(&container, 72_000), Some(1));
        assert_eq!(locate_chunk_via_seek_index(&container, 70_000), Some(1));
        assert_eq!(locate_chunk_via_seek_index(&container, 65_536), Some(1));
        assert_eq!(locate_chunk_via_seek_index(&container, 131_071), Some(1));
        assert_eq!(locate_chunk_via_seek_index(&container, 131_072), Some(2));
    }

    #[test]
    fn locate_chunk_via_seek_index_independent_of_seek_index_shape_and_size() {
        use crate::container::{
            CompressedChunkDesc, CompressionAlgorithm, ContainerFormat, SeekIndexEntry,
        };

        let num_chunks = 64usize;
        let chunk_len = 65_536usize;
        let chunks: Vec<CompressedChunkDesc> = (0..num_chunks)
            .map(|i| CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Compressed,
                payload_offset: 0x1e0 + i * 2048,
                payload_len: 2048,
                uncompressed_offset: (i as u64) * (chunk_len as u64),
                uncompressed_len: chunk_len,
            })
            .collect();
        let total_uncomp = (num_chunks as u64) * (chunk_len as u64);

        let make_container = |seek_index: Vec<SeekIndexEntry>| BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            },
            chunks: chunks.clone(),
            seek_index,
            total_uncompressed_bytes: total_uncomp,
        };

        let empty_seek = make_container(Vec::new());
        let sorted_seek = make_container(
            (0..num_chunks)
                .map(|i| SeekIndexEntry {
                    compressed_offset: (0x1e0 + i * 2048) as u64,
                    uncompressed_offset: (i as u64) * (chunk_len as u64),
                })
                .collect(),
        );
        let unsorted_seek = make_container(
            (0..num_chunks)
                .rev()
                .map(|i| SeekIndexEntry {
                    compressed_offset: (0x1e0 + i * 2048) as u64,
                    uncompressed_offset: (i as u64) * (chunk_len as u64) + 1234,
                })
                .collect(),
        );
        let large_seek = make_container(
            (0..50_000usize)
                .map(|i| SeekIndexEntry {
                    compressed_offset: (0x1e0 + (i % num_chunks) * 2048) as u64,
                    uncompressed_offset: ((i * 997) as u64) % total_uncomp,
                })
                .collect(),
        );

        let probes: [u64; 10] = [
            0,
            1,
            65_535,
            65_536,
            65_537,
            (31 * chunk_len + 12_345) as u64,
            total_uncomp - 1,
            total_uncomp,
            total_uncomp + 4096,
            u64::MAX,
        ];

        for &off in &probes {
            let expected = if off < total_uncomp {
                usize::try_from(off / (chunk_len as u64)).ok()
            } else {
                None
            };
            assert_eq!(locate_chunk_via_seek_index(&empty_seek, off), expected);
            assert_eq!(locate_chunk_via_seek_index(&sorted_seek, off), expected);
            assert_eq!(locate_chunk_via_seek_index(&unsorted_seek, off), expected);
            assert_eq!(locate_chunk_via_seek_index(&large_seek, off), expected);
        }
    }

    #[test]
    fn rejects_negative_page_or_non_positive_file_id_on_iam_and_pfs() {
        let bad_iam = craft_iam_page(0, 10, 222, 256, PageId::new(1, 0), &[], &[]);
        assert!(matches!(
            IamPage::parse(&Page::parse(&bad_iam).expect("page")),
            Err(BakError::InvalidPage { .. })
        ));
        let neg_iam = craft_iam_page(1, -5, 222, 256, PageId::new(1, 0), &[], &[]);
        assert!(matches!(
            IamPage::parse(&Page::parse(&neg_iam).expect("page")),
            Err(BakError::InvalidPage { .. })
        ));

        let mut bad_pfs = craft_pfs_page(1, &[1]);
        bad_pfs[32..36].copy_from_slice(&(-1i32).to_le_bytes());
        assert!(matches!(
            PfsPage::parse(&Page::parse(&bad_pfs).expect("page")),
            Err(BakError::InvalidPage { .. })
        ));
    }

    #[test]
    fn iam_slot1_extent_bitmap_handles_header_clamp_and_zero_skip() {
        // 1. Truncated slot 1 header (< 4 bytes before the 2-slot array at 8188).
        let mut short_hdr = craft_iam_page(1, 239, 222, 256, PageId::new(1, 0), &[], &[]);
        short_hdr[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&8185u16.to_le_bytes());
        assert!(matches!(
            IamPage::parse(&Page::parse(&short_hdr).expect("page")),
            Err(BakError::InvalidPage {
                file_id: 1,
                page_id: 239,
                detail: "IAM slot 1 shorter than 4-byte record header",
            })
        ));

        // 2. declared_len <= 4 returns an empty extent list even when trailing bytes are non-zero.
        for declared_len in [0u16, 3, 4] {
            let mut empty_len = craft_iam_page(1, 239, 222, 256, PageId::new(1, 0), &[], &[0, 9]);
            empty_len[192..194].copy_from_slice(&declared_len.to_le_bytes());
            let iam = IamPage::parse(&Page::parse(&empty_len).expect("page")).expect("iam");
            assert_eq!(iam.allocated_extents, Vec::<u64>::new());
        }

        // 3. Payloads exceeding 7988 bytes are clamped to 4 + EXTENT_BITMAP_MAX_BYTES, while
        //    sparse zero bytes between set bits are skipped in ascending order.
        let last_valid_extent = EXTENT_BITMAP_MAX_BYTES * 8 - 1;
        let mut clamped = craft_iam_page(
            1,
            239,
            222,
            256,
            PageId::new(1, 16), // base_extent = 2
            &[],
            &[1, 80, last_valid_extent],
        );
        clamped[192..194].copy_from_slice(&u16::MAX.to_le_bytes());
        // Set bits in bytes beyond the 7988-byte limit (194 + 7988 = 8182 < 8188).
        clamped[194 + EXTENT_BITMAP_MAX_BYTES] = 0xFF;
        clamped[194 + EXTENT_BITMAP_MAX_BYTES + 1] = 0xFF;
        let iam = IamPage::parse(&Page::parse(&clamped).expect("page")).expect("iam");
        assert_eq!(
            iam.allocated_extents,
            vec![3, 82, 2 + last_valid_extent as u64]
        );
    }

    #[test]
    fn decode_slot1_extent_bitmap_rejects_global_extent_overflow_with_iam_label() {
        let mut slot1 = vec![0u8; 4 + EXTENT_BITMAP_MAX_BYTES + 8];
        slot1[2..4].copy_from_slice(&u16::MAX.to_le_bytes());
        // Set bit 3 (local_ext = 3) so base_extent = u64::MAX - 2 overflows.
        slot1[4] = 1u8 << 3;
        let mut out = Vec::new();
        let err = decode_slot1_extent_bitmap(
            &slot1,
            u64::MAX - 2,
            PageId::new(1, 239),
            &IAM_BITMAP_LABELS,
            &mut out,
        )
        .expect_err("expected global_ext overflow");
        assert!(matches!(
            err,
            BakError::Overflow {
                context: "iam_global_extent"
            }
        ));
    }

    #[test]
    fn plan_and_decompress_selected_chunks_handles_empty_bomb_and_multi_run_slicing() {
        use crate::container::{
            CompressedChunkDesc, CompressionAlgorithm, ContainerFormat, SeekIndexEntry,
        };
        use crate::reader::SliceReader;

        // Multi-chunk container with 4 uncompressed 4096-byte chunks so an 8 KiB page spans 2 chunks.
        let mut bak_bytes = Vec::new();
        let mut chunks = Vec::new();
        let mut seek_index = Vec::new();
        for i in 0..4usize {
            let payload_offset = bak_bytes.len();
            let uncomp_off = u64::try_from(i * 4096).expect("u64");
            bak_bytes.extend(std::iter::repeat_n(
                u8::try_from(0x10 + i).expect("u8"),
                4096,
            ));
            chunks.push(CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Uncompressed,
                payload_offset,
                payload_len: 4096,
                uncompressed_offset: uncomp_off,
                uncompressed_len: 4096,
            });
            seek_index.push(SeekIndexEntry {
                compressed_offset: u64::try_from(payload_offset).expect("u64"),
                uncompressed_offset: uncomp_off,
            });
        }
        let container = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Zstd,
            },
            chunks,
            seek_index,
            total_uncompressed_bytes: 16384,
        };
        let reader = SliceReader(&bak_bytes);

        let mut scratch = SelectiveDecompressScratch::new();
        let empty_plan =
            plan_selected_chunks(&container, &[], 65536, None, 16384).expect("empty plan");
        let (empty_runs, empty_st) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &empty_plan,
            &mut scratch,
            None,
            None,
        )
        .expect("empty");
        assert!(empty_runs.is_empty());
        assert_eq!(empty_st.chunks_decompressed, 0);

        assert!(matches!(
            plan_selected_chunks(&container, &[0], 1000, None, 16384),
            Err(BakError::DecompressionBomb { .. })
        ));

        let multi_plan =
            plan_selected_chunks(&container, &[0, 1, 3], 65536, None, 16384).expect("multi plan");
        let (runs, st) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &multi_plan,
            &mut scratch,
            None,
            None,
        )
        .expect("runs");
        assert_eq!(runs.len(), 2);
        assert_eq!(st.chunks_decompressed, 3);
        assert!(slice_page_from_runs(&runs, 0).is_some());
        assert!(slice_page_from_runs(&runs, 8192).is_none());
    }

    fn build_zstd_scratch_test_container() -> (BakContainer, Vec<u8>, [Vec<u8>; 3], u64) {
        use crate::container::{
            CompressedChunkDesc, CompressionAlgorithm, ContainerFormat, SeekIndexEntry,
        };
        use ruzstd::encoding::{CompressionLevel, compress_to_vec};

        let plain0 = vec![0xA1u8; 4096];
        let plain1 = vec![0xB2u8; 4096];
        let plain2 = vec![0xC3u8; 8192];
        let comp0 = compress_to_vec(plain0.as_slice(), CompressionLevel::Fastest);
        let comp1 = compress_to_vec(plain1.as_slice(), CompressionLevel::Fastest);
        let comp2 = compress_to_vec(plain2.as_slice(), CompressionLevel::Fastest);
        let sfmb_pad = vec![0u8; 512];

        let mut bak_bytes = Vec::new();
        let mut chunks = Vec::new();
        let mut seek_index = Vec::new();
        let entries: [(ChunkKind, &[u8], usize); 4] = [
            (ChunkKind::Compressed, &comp0, plain0.len()),
            (ChunkKind::Compressed, &comp1, plain1.len()),
            (ChunkKind::Compressed, &comp2, plain2.len()),
            (ChunkKind::Sfmb, &sfmb_pad, sfmb_pad.len()),
        ];
        let mut uncomp_off = 0u64;
        for (i, (kind, payload, uncomp_len)) in entries.into_iter().enumerate() {
            let payload_offset = bak_bytes.len();
            bak_bytes.extend_from_slice(payload);
            chunks.push(CompressedChunkDesc {
                index: i,
                kind,
                payload_offset,
                payload_len: payload.len(),
                uncompressed_offset: uncomp_off,
                uncompressed_len: uncomp_len,
            });
            seek_index.push(SeekIndexEntry {
                compressed_offset: u64::try_from(payload_offset).expect("u64"),
                uncompressed_offset: uncomp_off,
            });
            uncomp_off = uncomp_off.saturating_add(u64::try_from(uncomp_len).expect("u64"));
        }

        let expected_total_comp = u64::try_from(comp0.len() + comp1.len() + comp2.len())
            .expect("total compressed bytes fits u64");
        let container = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Zstd,
            },
            chunks,
            seek_index,
            total_uncompressed_bytes: uncomp_off,
        };
        (
            container,
            bak_bytes,
            [plain0, plain1, plain2],
            expected_total_comp,
        )
    }

    #[test]
    fn selective_decompress_scratch_reuses_buffers_and_releases_permits() {
        use crate::reader::SliceReader;
        use unbak_core::ByteBudget;

        let (container, bak_bytes, [raw0, raw1, raw2], expected_total_comp) =
            build_zstd_scratch_test_container();
        let reader = SliceReader(&bak_bytes);
        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let mut scratch = SelectiveDecompressScratch::new();
        assert!(!scratch.has_zstd_decoder());

        // Window 1: chunk 0 (4096 bytes uncompressed).
        let win_plan_0 =
            plan_selected_chunks(&container, &[0], 65536, None, expected_total_comp).expect("p0");
        let mut permit0 = budget
            .try_acquire(win_plan_0.peak_bytes().expect("peak0"))
            .expect("try_acquire")
            .expect("permit0");
        let (runs0, stats0) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &win_plan_0,
            &mut scratch,
            Some(&mut permit0),
            None,
        )
        .expect("w0");
        assert_eq!(runs0[0].bytes, raw0);
        assert_eq!(stats0.total_compressed_bytes, expected_total_comp);
        assert_eq!(win_plan_0.scratch_bytes, win_plan_0.comp_scratch_bytes);
        assert!(scratch.has_zstd_decoder());
        let comp_ptr_0 = scratch.comp_scratch_ptr();
        drop((runs0, permit0));

        // Window 2: chunk 1 reuses comp_scratch pointer when capacity suffices without stale bytes.
        let win_plan_1 =
            plan_selected_chunks(&container, &[1], 65536, None, expected_total_comp).expect("p1");
        let (runs1, stats1) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &win_plan_1,
            &mut scratch,
            None,
            None,
        )
        .expect("w1");
        assert_eq!(runs1[0].bytes, raw1);
        assert_eq!(stats1.total_compressed_bytes, expected_total_comp);
        assert_eq!(win_plan_1.scratch_bytes, win_plan_1.comp_scratch_bytes);
        if win_plan_1.comp_scratch_bytes <= win_plan_0.comp_scratch_bytes {
            assert_eq!(scratch.comp_scratch_ptr(), comp_ptr_0);
        }
        drop(runs1);

        // Empty window preserves cached stats and scratch capacity.
        let empty_plan =
            plan_selected_chunks(&container, &[], 65536, None, expected_total_comp).expect("empty");
        let (empty_runs, empty_stats) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &empty_plan,
            &mut scratch,
            None,
            None,
        )
        .expect("empty decomp");
        assert!(empty_runs.is_empty());
        assert_eq!(empty_stats.chunks_decompressed, 0);
        assert_eq!(empty_stats.total_compressed_bytes, expected_total_comp);
        assert!(scratch.comp_scratch_capacity() >= win_plan_0.comp_scratch_bytes);

        // Window 3: larger chunk (8192 bytes) decodes directly into run buffer without uncomp_scratch.
        let win_plan_2 =
            plan_selected_chunks(&container, &[2], 65536, None, expected_total_comp).expect("p2");
        assert_eq!(win_plan_2.scratch_bytes, win_plan_2.comp_scratch_bytes);
        let (runs2, _) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &win_plan_2,
            &mut scratch,
            None,
            None,
        )
        .expect("w2");
        assert_eq!(runs2[0].bytes, raw2);
        drop(runs2);

        // release_scratch_buffers drops buffer + permit while keeping decoders warm.
        let scratch_cap = scratch.scratch_capacity_bytes();
        let sp = budget
            .try_acquire(scratch_cap)
            .expect("try_acquire")
            .expect("scratch permit");
        scratch.set_scratch_permit(sp);
        assert_eq!(budget.stats().in_use, scratch_cap);
        scratch.release_scratch_buffers();
        assert_eq!(scratch.comp_scratch_capacity(), 0);
        assert_eq!(scratch.permit_bytes(), 0);
        assert_eq!(budget.stats().in_use, 0);
        assert!(scratch.has_zstd_decoder());
    }

    #[test]
    fn selective_decompress_scratch_decodes_xpress_after_buffer_release() {
        use crate::container::{CompressedChunkDesc, CompressionAlgorithm, ContainerFormat};
        use crate::reader::SliceReader;

        let mut scratch = SelectiveDecompressScratch::new();
        scratch.ensure_capacity(1024);
        scratch.release_scratch_buffers();
        assert_eq!(scratch.scratch_capacity_bytes(), 0);

        let mut xpress_payload = vec![0u8; 256 + (4096 / 8) + 4];
        xpress_payload[0] = 1;
        let xpress_container = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            },
            chunks: vec![CompressedChunkDesc {
                index: 0,
                kind: ChunkKind::Compressed,
                payload_offset: 0,
                payload_len: xpress_payload.len(),
                uncompressed_offset: 0,
                uncompressed_len: 4096,
            }],
            seek_index: Vec::new(),
            total_uncompressed_bytes: 4096,
        };
        let xplan = plan_selected_chunks(
            &xpress_container,
            &[0],
            65536,
            None,
            u64::try_from(xpress_payload.len()).expect("u64"),
        )
        .expect("xplan");
        let (xruns, _) = decompress_selected_chunks_with_permit(
            &SliceReader(&xpress_payload),
            &xpress_container,
            &xplan,
            &mut scratch,
            None,
            None,
        )
        .expect("xpress decomp");
        assert_eq!(xruns[0].bytes, vec![0u8; 4096]);
    }

    fn craft_data_page(file_id: i16, page_id: i32, obj_id: i32, index_id: u16) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 1; // PageType::Data
        raw[6..8].copy_from_slice(&index_id.to_le_bytes());
        raw[24..28].copy_from_slice(&obj_id.to_le_bytes());
        raw[32..36].copy_from_slice(&page_id.to_le_bytes());
        raw[36..38].copy_from_slice(&file_id.to_le_bytes());
        raw
    }

    #[test]
    fn extent_ranges_for_aus_matches_page_set_across_uniform_mixed_partial_pfs_and_multifile() {
        // File 1: IAM with uniform extents (some allocated, some completely unallocated in PFS,
        // some beyond the PFS interval so fallback treats them as allocated) + mixed-extent
        // single-page slots (some allocated, some unallocated, one overlapping a uniform extent).
        let iam_file1_raw = craft_iam_page(
            1,
            239,
            222,
            1,
            PageId::new(1, 0),
            &[
                PageId::new(1, 17),   // extent 2 (allocated in PFS)
                PageId::new(1, 18),   // extent 2 (unallocated in PFS)
                PageId::new(1, 25),   // extent 3 (unallocated in PFS -> excluded)
                PageId::new(1, 8100), // beyond PFS interval 0 -> fallback allocated (extent 1012)
            ],
            &[10, 11, 12, 13, 20, 1020, 1021],
        );
        // File 2: IAM for the same AU on a secondary file with NO PFS page at all (partial PFS map).
        let iam_file2_raw = craft_iam_page(
            2,
            100,
            222,
            1,
            PageId::new(2, 0),
            &[PageId::new(2, 9)], // extent 1
            &[1, 2, 3, 7],
        );
        // Unrelated AU that must be ignored.
        let iam_other_raw = craft_iam_page(
            1,
            240,
            999,
            1,
            PageId::new(1, 0),
            &[PageId::new(1, 40)],
            &[5, 6],
        );

        // PFS for file 1 interval 0 only:
        // - single-page slot 17 allocated, 18 & 25 unallocated
        // - extent 10: page 80 allocated; extent 11: NONE allocated (filtered out);
        // - extent 12: page 99 allocated; extent 13: pages 104, 111 allocated;
        // - extent 20: NONE allocated (filtered out).
        // Extents 1020 & 1021 are in interval 1 (pages 8160..8176), which has no PFS page -> fallback allocated.
        let pfs_file1_raw = craft_pfs_page(1, &[17, 80, 99, 104, 111]);

        let iam1 = IamPage::parse(&Page::parse(&iam_file1_raw).expect("iam1")).expect("parse iam1");
        let iam2 = IamPage::parse(&Page::parse(&iam_file2_raw).expect("iam2")).expect("parse iam2");
        let iam_other =
            IamPage::parse(&Page::parse(&iam_other_raw).expect("iam_other")).expect("parse other");
        let pfs1 = PfsPage::parse(&Page::parse(&pfs_file1_raw).expect("pfs1")).expect("parse pfs1");

        let mut pfs_map = PfsMap::default();
        pfs_map.insert(pfs1);

        assert!(pfs_map.extent_has_allocated_page(1, 10));
        assert!(!pfs_map.extent_has_allocated_page(1, 11));
        assert!(pfs_map.extent_has_allocated_page(1, 12));
        assert!(pfs_map.extent_has_allocated_page(1, 13));
        assert!(!pfs_map.extent_has_allocated_page(1, 20));
        // No PFS interval covering file 1 interval 1 or file 2 -> fallback true.
        assert!(pfs_map.extent_has_allocated_page(1, 1020));
        assert!(pfs_map.extent_has_allocated_page(2, 1));

        let target_aus = HashSet::from([iam1.allocation_unit_id]);
        let index = AllocationIndex::from_parts(vec![iam2, iam_other, iam1], pfs_map, Vec::new());

        let page_set = index.page_set_for_aus(&target_aus);
        assert_eq!(
            index.allocated_page_count_for_aus(&target_aus),
            page_set.len()
        );

        for cap in [1u64, 2, 3, 64] {
            let expected_ranges = page_set.extent_ranges(cap);
            assert_eq!(
                index.extent_ranges_for_aus(&target_aus, cap),
                expected_ranges,
                "mismatch for max_extents_per_partition={cap}"
            );
            assert_eq!(
                index.extent_ranges_and_page_count_for_aus(&target_aus, cap),
                (expected_ranges, page_set.len()),
                "combined mismatch for max_extents_per_partition={cap}"
            );
        }
    }

    #[test]
    fn iam_pages_indexed_by_au_via_builder_and_from_parts() {
        let raw_au300_a = craft_iam_page(1, 30, 300, 1, PageId::new(1, 0), &[], &[1, 2]);
        let raw_au100 = craft_iam_page(1, 10, 100, 1, PageId::new(1, 0), &[], &[3]);
        let raw_au200_a = craft_iam_page(1, 20, 200, 1, PageId::new(1, 0), &[], &[4]);
        let raw_au200_b = craft_iam_page(2, 21, 200, 1, PageId::new(2, 0), &[], &[5]);
        let raw_au300_b = craft_iam_page(1, 31, 300, 1, PageId::new(1, 0), &[], &[6]);
        let raw_au200_c = craft_iam_page(1, 22, 200, 1, PageId::new(1, 0), &[], &[7]);

        let raw_pages = [
            &raw_au300_a,
            &raw_au100,
            &raw_au200_a,
            &raw_au200_b,
            &raw_au300_b,
            &raw_au200_c,
        ];

        let mut builder = AllocationIndexBuilder::new();
        let mut parsed_iams = Vec::with_capacity(raw_pages.len());
        for (idx, raw) in raw_pages.into_iter().enumerate() {
            let page = Page::parse(raw).expect("valid iam page");
            builder
                .observe_page((idx as u64) * 8192, &page)
                .expect("observe iam");
            parsed_iams.push(IamPage::parse(&page).expect("parse iam"));
        }

        let au100 = parsed_iams[1].allocation_unit_id;
        let au200 = parsed_iams[2].allocation_unit_id;
        let au300 = parsed_iams[0].allocation_unit_id;
        assert!(au100 < au200 && au200 < au300);

        let from_builder = builder.finish(None);
        let from_parts = AllocationIndex::from_parts(parsed_iams, PfsMap::default(), Vec::new());

        for index in [&from_builder, &from_parts] {
            assert_eq!(index.iam_pages().len(), 6);
            assert!(
                index.iam_pages().is_sorted_by_key(|p| p.allocation_unit_id),
                "iam_pages must be sorted by allocation_unit_id"
            );

            assert!(index.has_iam_for_au(au100));
            assert!(index.has_iam_for_au(au200));
            assert!(index.has_iam_for_au(au300));

            assert_eq!(index.iam_pages_for_au(au100).len(), 1);
            assert_eq!(
                index.iam_pages_for_au(au100)[0].iam_page_id,
                PageId::new(1, 10)
            );
            assert_eq!(
                index
                    .iam_pages_for_au(au200)
                    .iter()
                    .map(|iam| iam.iam_page_id)
                    .collect::<Vec<_>>(),
                vec![PageId::new(1, 20), PageId::new(1, 22), PageId::new(2, 21)]
            );
            assert_eq!(
                index
                    .iam_pages_for_au(au300)
                    .iter()
                    .map(|iam| iam.iam_page_id)
                    .collect::<Vec<_>>(),
                vec![PageId::new(1, 30), PageId::new(1, 31)]
            );

            // Missing AUs below min, between existing keys, and above max.
            for missing in [0u64, au100 - 1, au100 + 1, au200 + 1, au300 + 1, u64::MAX] {
                assert!(!index.has_iam_for_au(missing));
                assert_eq!(index.iam_pages_for_au(missing), []);
            }
        }
    }

    #[test]
    fn extent_ranges_and_page_count_handles_overlaps_invalid_slots_and_empty_targets() {
        // Two IAM pages for the same AU with overlapping single-page slots and uniform extents,
        // plus a second AU and a synthetic invalid negative file_id single-page slot.
        let iam_a = IamPage {
            allocation_unit_id: 42,
            iam_page_id: PageId::new(1, 10),
            next_iam_page: Some(PageId::new(1, 11)),
            start_page: PageId::new(1, 0),
            single_page_slots: vec![
                PageId::new(1, 16), // extent 2, bit 0 (allocated)
                PageId::new(1, 17), // extent 2, bit 1 (allocated)
                PageId::new(1, 80), // extent 10, overlaps uniform extent 10
                PageId::new(-1, 8), // invalid negative file_id -> ignored by u16::try_from
            ],
            allocated_extents: vec![10, 11, 12, 1020],
        };
        let iam_b = IamPage {
            allocation_unit_id: 42,
            iam_page_id: PageId::new(1, 11),
            next_iam_page: None,
            start_page: PageId::new(1, 0),
            single_page_slots: vec![
                PageId::new(1, 17), // duplicate slot across IAM pages
                PageId::new(1, 18), // extent 2, bit 2 (unallocated in PFS)
            ],
            allocated_extents: vec![10, 13],
        };
        let iam_file2 = IamPage {
            allocation_unit_id: 42,
            iam_page_id: PageId::new(2, 10),
            next_iam_page: None,
            start_page: PageId::new(2, 0),
            single_page_slots: vec![PageId::new(2, 9)],
            allocated_extents: vec![1, 2], // no PFS for file 2 -> 8 pages each (slot 9 overlaps ext 1)
        };
        let iam_other = IamPage {
            allocation_unit_id: 99,
            iam_page_id: PageId::new(1, 12),
            next_iam_page: None,
            start_page: PageId::new(1, 0),
            single_page_slots: vec![PageId::new(1, 24)],
            allocated_extents: vec![5, 6],
        };

        // PFS for file 1 interval 0:
        // - ext 2: pages 16, 17 allocated (page 18 unallocated)
        // - ext 10: pages 80, 81 allocated
        // - ext 11: none allocated
        // - ext 12: page 96 allocated
        // - ext 13: pages 104, 105, 106 allocated
        // - ext 1020: interval 1 (no PFS) -> fallback all 8 pages allocated
        let pfs_file1_raw = craft_pfs_page(1, &[16, 17, 80, 81, 96, 104, 105, 106]);
        let pfs1 = PfsPage::parse(&Page::parse(&pfs_file1_raw).expect("pfs1")).expect("parse pfs1");
        let mut pfs_map = PfsMap::default();
        pfs_map.insert(pfs1);

        let index = AllocationIndex::from_parts(
            vec![iam_other, iam_file2, iam_b, iam_a],
            pfs_map,
            Vec::new(),
        );

        // Empty and missing AU targets return empty ranges and 0 pages.
        assert_eq!(
            index.extent_ranges_and_page_count_for_aus(&HashSet::new(), 16),
            (Vec::new(), 0)
        );
        assert_eq!(index.allocated_page_count_for_aus(&HashSet::new()), 0);
        assert_eq!(
            index.extent_ranges_and_page_count_for_aus(&HashSet::from([777]), 16),
            (Vec::new(), 0)
        );
        assert_eq!(index.allocated_page_count_for_aus(&HashSet::from([777])), 0);

        // Compare against PageSet::from_iam_and_pfs (excluding invalid negative file_id slot
        // which PageSet::extent_ranges also skips).
        let target_aus = HashSet::from([42u64]);
        let page_set = PageSet::from_iam_and_pfs(index.iam_pages(), &index.pfs_map, &target_aus);
        assert_eq!(index.page_set_for_aus(&target_aus), page_set);

        // Expected distinct valid pages:
        // file 1: 2 (ext 2) + 2 (ext 10) + 0 (ext 11) + 1 (ext 12) + 3 (ext 13) + 8 (ext 1020) = 16
        // file 2: 8 (ext 1, includes slot 9) + 8 (ext 2) = 16
        // total = 32
        let expected_valid_pages = 32usize;
        assert_eq!(
            index.allocated_page_count_for_aus(&target_aus),
            expected_valid_pages,
            "allocated_page_count_for_aus must ignore negative file_id slots like extent_ranges_and_page_count_for_aus"
        );
        for cap in [0u64, 1, 2, 3, 64] {
            let expected_ranges = page_set.extent_ranges(cap);
            assert_eq!(
                index.extent_ranges_for_aus(&target_aus, cap),
                expected_ranges,
                "extent_ranges_for_aus mismatch for cap={cap}"
            );
            assert_eq!(
                index.extent_ranges_and_page_count_for_aus(&target_aus, cap),
                (expected_ranges, expected_valid_pages),
                "extent_ranges_and_page_count_for_aus mismatch for cap={cap}"
            );
        }

        // For an AU without invalid slots, all three page-count paths agree identically.
        let other_aus = HashSet::from([99u64]);
        let other_set = index.page_set_for_aus(&other_aus);
        let (other_ranges, other_count) =
            index.extent_ranges_and_page_count_for_aus(&other_aus, 64);
        assert_eq!(other_ranges, index.extent_ranges_for_aus(&other_aus, 64));
        assert_eq!(other_ranges, other_set.extent_ranges(64));
        assert_eq!(other_count, index.allocated_page_count_for_aus(&other_aus));
        assert_eq!(other_count, other_set.len());
    }

    #[test]
    fn allocation_index_builder_deduplicates_last_writer_wins_and_filters_aus() {
        let p1_raw = craft_data_page(1, 10, 500, 1);
        let p2_raw = craft_data_page(1, 20, 500, 1);
        let p3_raw = craft_data_page(1, 30, 501, 1); // different AU
        let target_au = Page::parse(&p1_raw)
            .expect("p1")
            .header()
            .allocation_unit_id();

        // Non-monotonic offsets for duplicate PageId (1, 20): last observed (offset 512) must win
        // over earlier observed (offset 99_000).
        let mut builder_all = AllocationIndexBuilder::new();
        builder_all
            .observe_page(99_000, &Page::parse(&p2_raw).expect("p2"))
            .expect("obs");
        builder_all
            .observe_page(8_192, &Page::parse(&p1_raw).expect("p1"))
            .expect("obs");
        builder_all
            .observe_page(16_384, &Page::parse(&p3_raw).expect("p3"))
            .expect("obs");
        builder_all
            .observe_page(512, &Page::parse(&p2_raw).expect("p2 dup"))
            .expect("obs");
        builder_all
            .observe_page(24_576, &Page::parse(&p1_raw).expect("p1 dup"))
            .expect("obs");

        let idx_all = builder_all.finish(None);
        assert_eq!(
            idx_all.page_mtf_offsets(),
            &[
                (PageId::new(1, 10), 24_576),
                (PageId::new(1, 20), 512),
                (PageId::new(1, 30), 16_384),
            ]
        );
        assert_eq!(idx_all.page_mtf_offset(PageId::new(1, 10)), Some(24_576));
        assert_eq!(idx_all.page_mtf_offset(PageId::new(1, 20)), Some(512));
        assert_eq!(idx_all.page_mtf_offset(PageId::new(1, 99)), None);
        assert_eq!(
            idx_all
                .page_mtf_offsets_in_range(PageId::new(1, 10), PageId::new(1, 25))
                .collect::<Vec<_>>(),
            &[(PageId::new(1, 10), 24_576), (PageId::new(1, 20), 512)]
        );
        assert_eq!(
            idx_all
                .page_mtf_offsets_in_range(PageId::new(1, 25), PageId::new(1, 10))
                .count(),
            0
        );

        // Filtered by relevant_aus: page 30 (AU 501) is dropped, last-writer-wins still holds.
        let mut builder_filtered = AllocationIndexBuilder::new();
        builder_filtered
            .observe_page(99_000, &Page::parse(&p2_raw).expect("p2"))
            .expect("obs");
        builder_filtered
            .observe_page(16_384, &Page::parse(&p3_raw).expect("p3"))
            .expect("obs");
        builder_filtered
            .observe_page(512, &Page::parse(&p2_raw).expect("p2 dup"))
            .expect("obs");
        let relevant = HashSet::from([target_au]);
        let idx_filtered = builder_filtered.finish(Some(&relevant));
        assert_eq!(
            idx_filtered.page_mtf_offsets(),
            &[(PageId::new(1, 20), 512)]
        );
    }

    #[test]
    fn page_runs_match_per_page_map_with_overlaps_and_file_boundaries() {
        let page = PAGE_SIZE as u64;
        // (file, first page, page count, mtf offset): later entries overwrite earlier ones in the
        // middle, at the start, at the end, exactly, and across several runs.
        let writes: &[(i16, i32, i32, u64)] = &[
            (1, 100, 50, 0),
            (2, 100, 10, 1_000 * page),
            (1, 110, 5, 2_000 * page),
            (1, 95, 10, 3_000 * page),
            (1, 145, 10, 4_000 * page),
            (2, 100, 10, 5_000 * page),
            (1, 108, 40, 6_000 * page),
            (1, 200, 1, 7_000 * page),
        ];
        let mut builder = AllocationIndexBuilder::new();
        let mut expected = BTreeMap::new();
        for &(file_id, first, count, base) in writes {
            for delta in 0..count {
                let raw = craft_data_page(file_id, first + delta, 500, 1);
                let off = base + u64::try_from(delta).expect("u64") * page;
                builder
                    .observe_page(off, &Page::parse(&raw).expect("page"))
                    .expect("observe");
                expected.insert(PageId::new(file_id, first + delta), off);
            }
        }
        assert_eq!(builder.page_runs.len(), writes.len());

        let index = builder.finish(None);
        assert_eq!(
            index.page_mtf_offsets(),
            expected.iter().map(|(&p, &o)| (p, o)).collect::<Vec<_>>()
        );
        for file_id in 0..4i16 {
            for page_id in 90..205 {
                let pid = PageId::new(file_id, page_id);
                assert_eq!(index.page_mtf_offset(pid), expected.get(&pid).copied());
            }
        }
        for (lower, upper) in [
            (PageId::new(1, 90), PageId::new(1, 101)),
            (PageId::new(1, 109), PageId::new(1, 149)),
            (PageId::new(1, 150), PageId::new(2, 105)),
            (PageId::new(0, 0), PageId::new(3, 0)),
            (PageId::new(1, 160), PageId::new(1, 190)),
            (PageId::new(2, 5), PageId::new(1, 5)),
        ] {
            let want: Vec<_> = expected
                .iter()
                .filter(|&(&pid, _)| pid >= lower && pid < upper)
                .map(|(&p, &o)| (p, o))
                .collect();
            assert_eq!(
                index
                    .page_mtf_offsets_in_range(lower, upper)
                    .collect::<Vec<_>>(),
                want,
                "range {lower:?}..{upper:?}"
            );
        }
    }

    #[test]
    fn allocation_index_builder_enforces_byte_budget_and_releases_permits() {
        // Every second page id is skipped so each page starts its own run. 200 bytes allows a few
        // run entries, then must fail with BudgetExceeded and release all permits on drop.
        let budget = Arc::new(ByteBudget::new(200).expect("200B budget"));
        let mut builder = AllocationIndexBuilder::with_budget(Arc::clone(&budget));

        let mut observed = 0usize;
        let mut hit_budget_exceeded = false;
        for i in 0..64i32 {
            let raw = craft_data_page(1, i * 2, 500, 1);
            let page = Page::parse(&raw).expect("page");
            match builder.observe_page(u64::try_from(i).expect("u64") * PAGE_SIZE as u64, &page) {
                Ok(()) => {
                    observed += 1;
                    assert!(budget.stats().in_use > 0);
                    assert!(budget.stats().in_use <= budget.capacity());
                }
                Err(BakError::Core(CoreError::BudgetExceeded { .. })) => {
                    hit_budget_exceeded = true;
                    break;
                }
                Err(other) => panic!("unexpected error: {other:?}"),
            }
        }
        assert!(observed > 0, "at least one page should fit in 200B budget");
        assert!(
            hit_budget_exceeded,
            "expected BudgetExceeded when exhausted"
        );
        drop(builder);
        assert_eq!(
            budget.stats().in_use,
            0,
            "dropping builder after BudgetExceeded must release all permits"
        );

        // With sufficient budget, finish() must release all builder permits back to 0.
        let ok_budget = Arc::new(ByteBudget::new(16 * 1024).expect("16 KiB budget"));
        let mut ok_builder = AllocationIndexBuilder::with_budget(Arc::clone(&ok_budget));
        for i in 0..32i32 {
            let raw = craft_data_page(1, i, 500, 1);
            ok_builder
                .observe_page(
                    u64::try_from(i).expect("u64") * PAGE_SIZE as u64,
                    &Page::parse(&raw).expect("page"),
                )
                .expect("observe");
        }
        assert!(ok_budget.stats().in_use > 0);
        let idx = ok_builder.finish(None);
        assert_eq!(idx.page_mtf_offsets().len(), 32);
        assert_eq!(
            ok_budget.stats().in_use,
            0,
            "finish() must release all builder permits"
        );
    }

    #[test]
    fn allocation_index_builder_enforces_byte_budget_on_dense_iam_pages() {
        // Craft a dense IAM page with all 7,988 extent bitmap bytes set to 0xFF (~511 KiB of u64s).
        let mut dense_iam = craft_iam_page(1, 10, 222, 256, PageId::new(1, 0), &[], &[]);
        dense_iam[192..194].copy_from_slice(
            &u16::try_from(4 + EXTENT_BITMAP_MAX_BYTES)
                .expect("u16")
                .to_le_bytes(),
        );
        dense_iam[194..194 + EXTENT_BITMAP_MAX_BYTES].fill(0xFF);

        // 1 MiB budget can hold 1 dense IAM page (~511 KiB) plus container overhead, but not 3.
        let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("1 MiB budget"));
        let mut builder = AllocationIndexBuilder::with_budget(Arc::clone(&budget));

        let mut observed = 0usize;
        let mut hit_budget_exceeded = false;
        for i in 0..4i32 {
            let mut raw = dense_iam;
            raw[32..36].copy_from_slice(&(10 + i * 2).to_le_bytes());
            let page = Page::parse(&raw).expect("valid iam page");
            match builder.observe_page(u64::try_from(i).expect("u64") * PAGE_SIZE as u64, &page) {
                Ok(()) => {
                    observed += 1;
                    assert!(budget.stats().in_use > 0);
                    assert!(budget.stats().in_use <= budget.capacity());
                }
                Err(BakError::Core(CoreError::BudgetExceeded { .. })) => {
                    hit_budget_exceeded = true;
                    break;
                }
                Err(other) => panic!("unexpected error: {other:?}"),
            }
        }
        assert!(
            observed >= 1,
            "at least one dense IAM page should fit in 1 MiB"
        );
        assert!(
            hit_budget_exceeded,
            "expected BudgetExceeded on dense IAM scan"
        );
        drop(builder);
        assert_eq!(
            budget.stats().in_use,
            0,
            "dropping builder after IAM BudgetExceeded must release all permits"
        );
    }

    #[test]
    fn allocation_index_builder_enforces_byte_budget_on_pfs_pages_and_releases_on_finish() {
        // Each PFS interval stores 8,088 status bytes (~8 KiB). 20 KiB allows 2 intervals, not 4.
        let budget = Arc::new(ByteBudget::new(20 * 1024).expect("20 KiB budget"));
        let mut builder = AllocationIndexBuilder::with_budget(Arc::clone(&budget));

        let mut observed = 0usize;
        let mut hit_budget_exceeded = false;
        for interval in 0..4i32 {
            let pfs_page_id = if interval == 0 {
                1
            } else {
                interval * PFS_INTERVAL_PAGES
            };
            let mut raw = craft_pfs_page(1, &[0, 1]);
            raw[32..36].copy_from_slice(&pfs_page_id.to_le_bytes());
            let page = Page::parse(&raw).expect("valid pfs page");
            match builder.observe_page(
                u64::try_from(interval).expect("u64") * PAGE_SIZE as u64,
                &page,
            ) {
                Ok(()) => {
                    observed += 1;
                    assert!(budget.stats().in_use > 0);
                    assert!(budget.stats().in_use <= budget.capacity());
                }
                Err(BakError::Core(CoreError::BudgetExceeded { .. })) => {
                    hit_budget_exceeded = true;
                    break;
                }
                Err(other) => panic!("unexpected error: {other:?}"),
            }
        }
        assert!(observed >= 1, "at least one PFS page should fit in 20 KiB");
        assert!(
            hit_budget_exceeded,
            "expected BudgetExceeded on multi-interval PFS scan"
        );
        drop(builder);
        assert_eq!(
            budget.stats().in_use,
            0,
            "dropping builder after PFS BudgetExceeded must release all permits"
        );

        // With sufficient budget, replacing an existing PFS interval does not double-charge,
        // and finish() releases all permits back to 0.
        let ok_budget = Arc::new(ByteBudget::new(64 * 1024).expect("64 KiB budget"));
        let mut ok_builder = AllocationIndexBuilder::with_budget(Arc::clone(&ok_budget));
        let pfs1 = craft_pfs_page(1, &[0, 1]);
        ok_builder
            .observe_page(0, &Page::parse(&pfs1).expect("pfs1"))
            .expect("first pfs1");
        let after_first = ok_budget.stats().in_use;
        assert!(after_first >= usize::try_from(PFS_INTERVAL_PAGES).expect("usize"));
        ok_builder
            .observe_page(PAGE_SIZE as u64, &Page::parse(&pfs1).expect("pfs1 copy"))
            .expect("second pfs1 copy");
        let after_dup = ok_budget.stats().in_use;
        assert!(
            after_dup - after_first < 1024,
            "replacing existing PFS interval should not double-charge status_bytes"
        );
        let _idx = ok_builder.finish(None);
        assert_eq!(
            ok_budget.stats().in_use,
            0,
            "finish() must release all IAM/PFS builder permits"
        );
    }

    #[test]
    fn chunk_range_overlapping_page_matches_chunks_overlapping_page() {
        use crate::container::{CompressedChunkDesc, CompressionAlgorithm, ContainerFormat};

        let empty_container = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            },
            chunks: Vec::new(),
            seek_index: Vec::new(),
            total_uncompressed_bytes: 0,
        };
        assert_eq!(chunk_range_overlapping_page(&empty_container, 0), None);
        assert_eq!(
            chunks_overlapping_page(&empty_container, 0),
            Vec::<usize>::new()
        );

        // 4 contiguous 4096-byte chunks covering [0..16384) and 1 16384-byte chunk covering
        // [16384..32768) so we exercise single-chunk, 2-chunk, 3-chunk, and out-of-bounds offsets.
        let chunk_specs: &[(u64, usize)] = &[
            (0, 4096),
            (4096, 4096),
            (8192, 4096),
            (12288, 4096),
            (16384, 16384),
        ];
        let chunks = chunk_specs
            .iter()
            .enumerate()
            .map(|(i, &(uncomp_off, uncomp_len))| CompressedChunkDesc {
                index: i,
                kind: ChunkKind::Compressed,
                payload_offset: i * 1024,
                payload_len: 512,
                uncompressed_offset: uncomp_off,
                uncompressed_len: uncomp_len,
            })
            .collect();
        let container = BakContainer {
            format: ContainerFormat::MssqlBakV2 {
                version: 2,
                algorithm: CompressionAlgorithm::Xpress,
            },
            chunks,
            seek_index: Vec::new(),
            total_uncompressed_bytes: 32768,
        };

        let test_offsets = [
            0u64,   // spans chunks 0..2
            1,      // spans chunks 0..3
            4096,   // spans chunks 1..3
            8192,   // spans chunks 2..4
            12288,  // spans chunks 3..5
            16384,  // single chunk 4..5
            24576,  // single chunk 4..5 (ends exactly at 32768)
            28672,  // starts in chunk 4, extends past container end -> 4..5
            32768,  // out of bounds -> None
            99_999, // far out of bounds -> None
        ];

        for off in test_offsets {
            let expected = chunks_overlapping_page(&container, off);
            let actual: Vec<usize> =
                chunk_range_overlapping_page(&container, off).map_or_default(Iterator::collect);
            assert_eq!(actual, expected, "mismatch at offset {off}");
        }
        assert_eq!(chunk_range_overlapping_page(&container, 0), Some(0..2));
        assert_eq!(chunk_range_overlapping_page(&container, 1), Some(0..3));
        assert_eq!(chunk_range_overlapping_page(&container, 16384), Some(4..5));
        assert_eq!(chunk_range_overlapping_page(&container, 32768), None);

        // Also exercise out-of-order page offsets and cancellation in chunks_for_extent_range_cancellable.
        let index = AllocationIndex::from_parts(
            Vec::new(),
            PfsMap::default(),
            vec![
                (PageId::new(1, 0), 16384), // chunk 4
                (PageId::new(1, 1), 24576), // chunk 4 (same-chunk fast path)
                (PageId::new(1, 2), 0),     // chunks 0, 1 (out-of-order jump)
                (PageId::new(1, 3), 8192),  // chunks 2, 3 (adjacent jump)
                (PageId::new(1, 4), 32768), // out-of-bounds
            ],
        );
        let range = ExtentRange {
            file_id: 1,
            start_extent: 0,
            end_extent: 1,
        };
        let resolved = index
            .chunks_for_extent_range_cancellable(&container, range, None)
            .expect("resolve");
        assert_eq!(resolved, vec![0, 1, 2, 3, 4]);

        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(matches!(
            index.chunks_for_extent_range_cancellable(&container, range, Some(&cancel)),
            Err(CoreError::Cancelled)
        ));
    }

    #[test]
    fn plan_selected_sorted_and_runs_match_plan_selected_chunks() {
        let (container, _bak_bytes, _raws, expected_total_comp) =
            build_zstd_scratch_test_container();

        let cases: &[(&[usize], Option<usize>)] = &[
            (&[], None),
            (&[0], None),
            (&[0, 1], Some(65_536)),
            (&[0, 2], Some(16_384)),
            (&[0, 1, 2], Some(32_768)),
        ];
        for &(sorted, budget_cap) in cases {
            let mut unsorted = sorted.to_vec();
            unsorted.reverse();
            if let Some(&first) = sorted.first() {
                unsorted.push(first);
            }
            let expected = plan_selected_chunks(
                &container,
                &unsorted,
                65_536,
                budget_cap,
                expected_total_comp,
            )
            .expect("reference plan");
            let from_sorted = plan_selected_sorted_chunks(
                &container,
                sorted,
                65_536,
                budget_cap,
                expected_total_comp,
            )
            .expect("sorted plan");
            let from_runs = plan_selected_chunk_runs(
                &container,
                expected.runs.clone(),
                65_536,
                budget_cap,
                expected_total_comp,
            )
            .expect("runs plan");

            for actual in [&from_sorted, &from_runs] {
                assert_eq!(actual.runs, expected.runs);
                assert_eq!(actual.unique_count, expected.unique_count);
                assert_eq!(actual.total_uncomp, expected.total_uncomp);
                assert_eq!(actual.comp_scratch_bytes, expected.comp_scratch_bytes);
                assert_eq!(actual.scratch_bytes, expected.scratch_bytes);
                assert_eq!(
                    actual.total_compressed_bytes,
                    expected.total_compressed_bytes
                );
            }
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn selective_decompress_scratch_pools_reuses_caps_and_releases_run_buffers() {
        use crate::reader::SliceReader;
        use unbak_core::ByteBudget;

        let (container, bak_bytes, [raw0, raw1, raw2], expected_total_comp) =
            build_zstd_scratch_test_container();
        let reader = SliceReader(&bak_bytes);
        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let mut scratch = SelectiveDecompressScratch::new();

        // Window 1: chunk 0 (4096 B). Recycle run buffer with its ByteBudget permit.
        let p0 = plan_selected_sorted_chunks(&container, &[0], 65_536, None, expected_total_comp)
            .expect("p0");
        let mut permit0 = budget
            .try_acquire(p0.peak_bytes().expect("peak0"))
            .expect("try_acquire")
            .expect("permit0");
        let (runs0, _) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &p0,
            &mut scratch,
            Some(&mut permit0),
            None,
        )
        .expect("w0");
        assert_eq!(runs0[0].bytes, raw0);
        let run_ptr_0 = runs0[0].bytes.as_ptr();
        let comp_cap = scratch.comp_scratch_capacity();
        let comp_permit = permit0.split(comp_cap).expect("comp permit");
        scratch.set_scratch_permit(comp_permit);
        drop(permit0);

        scratch.recycle_runs(runs0, 65_536);
        assert_eq!(scratch.run_buf_pool_len(), 1);
        assert!(scratch.run_buf_pool_capacity() >= raw0.len());
        assert_eq!(scratch.permit_bytes(), scratch.scratch_capacity_bytes());
        assert_eq!(budget.stats().in_use, scratch.permit_bytes());

        // Window 2: chunk 1 (4096 B) reuses the pooled run buffer pointer with zero new allocation.
        let p1 = plan_selected_sorted_chunks(&container, &[1], 65_536, None, expected_total_comp)
            .expect("p1");
        let planned_runs = scratch
            .trim_unused_and_plan_run_bytes(&container, &p1)
            .expect("plan runs");
        assert_eq!(planned_runs, raw1.len());
        let mut permit1 = scratch.take_scratch_permit().expect("reused permit");
        let needed1 = planned_runs + scratch.comp_scratch_capacity().max(p1.comp_scratch_bytes);
        if permit1.bytes() < needed1 {
            let extra = budget
                .try_acquire(needed1 - permit1.bytes())
                .expect("try_acquire")
                .expect("extra");
            permit1.merge(extra).expect("merge");
        }
        let (runs1, _) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &p1,
            &mut scratch,
            Some(&mut permit1),
            None,
        )
        .expect("w1");
        assert_eq!(runs1[0].bytes, raw1);
        assert_eq!(
            runs1[0].bytes.as_ptr(),
            run_ptr_0,
            "expected pooled run buffer pointer reuse across consecutive same-size windows"
        );
        drop((runs1, permit1));

        // Oversized run (chunk 2 = 8192 B) is NOT retained when max_pool_bytes = 4096.
        let p2 = plan_selected_sorted_chunks(&container, &[2], 65_536, None, expected_total_comp)
            .expect("p2");
        let mut permit2 = budget
            .try_acquire(p2.peak_bytes().expect("peak2"))
            .expect("try_acquire")
            .expect("permit2");
        let (runs2, _) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &p2,
            &mut scratch,
            Some(&mut permit2),
            None,
        )
        .expect("w2");
        assert_eq!(runs2[0].bytes, raw2);
        drop(permit2);
        scratch.recycle_runs(runs2, 4096);
        assert_eq!(scratch.run_buf_pool_len(), 0);
        assert_eq!(scratch.run_buf_pool_capacity(), 0);
        assert_eq!(budget.stats().in_use, 0);

        // release_scratch_buffers drops pooled run buffers + permits while keeping ZSTD decoder warm.
        let mut permit3 = budget
            .try_acquire(p0.peak_bytes().expect("peak0"))
            .expect("try_acquire")
            .expect("permit3");
        let (runs3, _) = decompress_selected_chunks_with_permit(
            &reader,
            &container,
            &p0,
            &mut scratch,
            Some(&mut permit3),
            None,
        )
        .expect("w3");
        drop(permit3);
        scratch.recycle_runs(runs3, 65_536);
        assert_eq!(scratch.run_buf_pool_len(), 1);
        assert!(budget.stats().in_use >= raw0.len());
        scratch.release_scratch_buffers();
        assert_eq!(scratch.run_buf_pool_len(), 0);
        assert_eq!(scratch.run_buf_pool_capacity(), 0);
        assert_eq!(scratch.permit_bytes(), 0);
        assert_eq!(budget.stats().in_use, 0);
        assert!(scratch.has_zstd_decoder());

        // bench_plan_and_decompress_windows reuses the single pooled run buffer across windows.
        let metrics = bench_plan_and_decompress_windows(
            &reader,
            &container,
            &[vec![0], vec![1], vec![0], vec![1]],
            65_536,
            None,
            0,
        )
        .expect("bench windows");
        assert_eq!(metrics.chunks_decompressed, 4);
        assert_eq!(metrics.run_buffer_allocations, 1);
    }

    #[test]
    fn allocation_index_builder_window_reservation_grows_page_runs_geometrically() {
        let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).expect("budget"));
        let mut builder = AllocationIndexBuilder::with_budget(Arc::clone(&budget));
        let windows = 64usize;
        let pages_per_window = 64usize;
        let mut reallocs = 0usize;
        let mut prev_cap = 0usize;
        let mut raw_page = [0u8; PAGE_SIZE];
        raw_page[0] = 1; // header_version
        raw_page[1] = 1; // PageType::Data
        raw_page[36..38].copy_from_slice(&1i16.to_le_bytes());

        for w in 0..windows {
            let needed = builder.additional_budget_bytes_for_pages(pages_per_window, None);
            if needed > 0 {
                let permit = budget
                    .try_acquire(needed)
                    .expect("try_acquire")
                    .expect("permit");
                builder
                    .reserve_with_permit(pages_per_window, None, permit)
                    .expect("reserve_with_permit");
            }
            if builder.page_runs.capacity() != prev_cap {
                reallocs += 1;
                prev_cap = builder.page_runs.capacity();
            }
            for p in 0..pages_per_window {
                // Non-contiguous page IDs (step by 2) prevent run coalescing.
                let page_id = i32::try_from((w * pages_per_window + p) * 2).expect("i32");
                raw_page[32..36].copy_from_slice(&page_id.to_le_bytes());
                let page = Page::parse(&raw_page).expect("page");
                let mtf_off = u64::try_from((w * pages_per_window + p) * PAGE_SIZE).expect("u64");
                builder.observe_page(mtf_off, &page).expect("observe_page");
            }
        }

        let total_pages = windows * pages_per_window;
        assert_eq!(builder.page_runs.len(), total_pages);
        assert!(
            reallocs <= 10,
            "expected O(log W) reallocations across {windows} windows, got {reallocs}"
        );
        assert!(
            builder.permit_bytes() >= builder.page_runs.capacity() * std::mem::size_of::<PageRun>()
        );
        let index = builder.finish(None);
        assert_eq!(index.page_runs.len(), total_pages);
        assert_eq!(index.page_runs.capacity(), total_pages);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn reserve_budgeted_halves_near_cap_before_single_entry_fallback() {
        let max_entries = 1_500usize;
        let elem_size = std::mem::size_of::<PageRun>();
        let budget = ByteBudget::new(max_entries * elem_size).expect("budget");
        let mut permit = None;
        let mut tracked = 0usize;
        let mut runs: Vec<PageRun> = Vec::new();
        let mut reallocs = 0usize;
        let mut prev_cap = 0usize;

        for i in 0..max_entries {
            reserve_budgeted(&mut runs, Some(&budget), &mut permit, &mut tracked)
                .expect("fits budget");
            if runs.capacity() != prev_cap {
                reallocs += 1;
                prev_cap = runs.capacity();
            }
            runs.push(PageRun {
                start: PageId::new(1, i32::try_from(i).expect("i32")),
                pages: 1,
                seq: u32::try_from(i).expect("u32"),
                mtf_offset: 0,
                data_or_lob_au: None,
            });
        }

        assert!(
            reallocs <= 20,
            "halving fallback should avoid reserve_exact(1) thrashing, got {reallocs} reallocs"
        );
        assert!(budget.stats().peak_in_use <= budget.capacity());
        assert_eq!(tracked, max_entries * elem_size);

        let err = reserve_budgeted(&mut runs, Some(&budget), &mut permit, &mut tracked)
            .expect_err("must reject when budget is full");
        assert!(matches!(
            err,
            BakError::Core(CoreError::BudgetExceeded { .. })
        ));
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    fn is_live_page_linear(
        index: &AllocationIndex,
        allocation_unit_id: u64,
        pid: PageId,
        mtf_offset: u64,
    ) -> bool {
        if index.page_mtf_offset(pid) != Some(mtf_offset) || !index.pfs_map.is_allocated(pid) {
            return false;
        }
        let iam_pages = index.iam_pages_for_au(allocation_unit_id);
        iam_pages.is_empty()
            || iam_pages.iter().any(|iam| {
                iam.single_page_slots.contains(&pid)
                    || (iam.start_page.file_id == pid.file_id
                        && pid
                            .extent_id()
                            .is_some_and(|ext| iam.allocated_extents.binary_search(&ext).is_ok()))
            })
    }

    #[test]
    fn iam_pages_sorted_by_au_start_page_and_iam_page_id_via_builder_and_from_parts() {
        struct IamSpec<'a> {
            fid: i16,
            pid: i32,
            obj: i32,
            start: PageId,
            slots: &'a [PageId],
            extents: &'a [usize],
        }
        let gam_pages =
            i32::try_from(IAM_GAM_INTERVAL_EXTENTS * PAGES_PER_EXTENT_U64).expect("i32");
        let specs = [
            IamSpec {
                fid: 1,
                pid: 50,
                obj: 200,
                start: PageId::new(1, gam_pages),
                slots: &[PageId::new(1, 9)],
                extents: &[1],
            },
            IamSpec {
                fid: 1,
                pid: 40,
                obj: 200,
                start: PageId::new(1, 0),
                slots: &[PageId::new(1, 9), PageId::new(2, 12)],
                extents: &[2],
            },
            IamSpec {
                fid: 1,
                pid: 30,
                obj: 200,
                start: PageId::new(1, 0),
                slots: &[PageId::new(1, 8)],
                extents: &[3],
            },
            IamSpec {
                fid: 2,
                pid: 10,
                obj: 200,
                start: PageId::new(2, 0),
                slots: &[PageId::new(1, 8)],
                extents: &[4],
            },
            IamSpec {
                fid: 1,
                pid: 20,
                obj: 100,
                start: PageId::new(1, gam_pages),
                slots: &[PageId::new(1, 16)],
                extents: &[5],
            },
        ];

        let mut builder = AllocationIndexBuilder::new();
        let mut parsed = Vec::with_capacity(specs.len());
        for (i, s) in specs.iter().enumerate() {
            let raw = craft_iam_page(s.fid, s.pid, s.obj, 1, s.start, s.slots, s.extents);
            let page = Page::parse(&raw).expect("valid iam");
            builder
                .observe_page((i as u64) * PAGE_SIZE as u64, &page)
                .expect("observe iam");
            parsed.push(IamPage::parse(&page).expect("parse iam"));
        }
        let au100 = parsed[4].allocation_unit_id;
        let au200 = parsed[0].allocation_unit_id;

        let from_builder = builder.finish(None);
        let from_parts = AllocationIndex::from_parts(parsed, PfsMap::default(), Vec::new());

        let expected_au200_order = vec![
            (PageId::new(1, 0), PageId::new(1, 30)),
            (PageId::new(1, 0), PageId::new(1, 40)),
            (PageId::new(1, gam_pages), PageId::new(1, 50)),
            (PageId::new(2, 0), PageId::new(2, 10)),
        ];
        let expected_slots = vec![
            (au100, PageId::new(1, 16)),
            (au200, PageId::new(1, 8)),
            (au200, PageId::new(1, 9)),
            (au200, PageId::new(2, 12)),
        ];

        for index in [&from_builder, &from_parts] {
            assert!(index.iam_pages().is_sorted_by_key(|p| (
                p.allocation_unit_id,
                p.start_page,
                p.iam_page_id
            )));
            let actual_order: Vec<_> = index
                .iam_pages_for_au(au200)
                .iter()
                .map(|p| (p.start_page, p.iam_page_id))
                .collect();
            assert_eq!(actual_order, expected_au200_order);
            assert_eq!(index.single_page_slots, expected_slots);
        }
    }

    #[test]
    fn is_live_page_matches_linear_scan_across_intervals_files_overlaps_and_slots() {
        let gam_ext = IAM_GAM_INTERVAL_EXTENTS;
        let gam_pages = i32::try_from(gam_ext * PAGES_PER_EXTENT_U64).expect("i32");
        let au = 42u64;
        let au_no_iam = 99u64;

        let iams = vec![
            // Interval 0 on file 1, plus cross-interval and cross-file single-page slots.
            IamPage {
                allocation_unit_id: au,
                iam_page_id: PageId::new(1, 10),
                next_iam_page: None,
                start_page: PageId::new(1, 0),
                single_page_slots: vec![PageId::new(1, gam_pages * 2 + 3), PageId::new(2, 25)],
                allocated_extents: vec![2, gam_ext - 1],
            },
            // Duplicate start_page = (1, 0) with disjoint extent.
            IamPage {
                allocation_unit_id: au,
                iam_page_id: PageId::new(1, 11),
                next_iam_page: None,
                start_page: PageId::new(1, 0),
                single_page_slots: vec![PageId::new(2, 25)],
                allocated_extents: vec![5],
            },
            // Staggered overlapping GAM interval starting at extent 100 (page 800),
            // covering extent `gam_ext` (page `gam_pages`) which interval 0 cannot cover.
            IamPage {
                allocation_unit_id: au,
                iam_page_id: PageId::new(1, 12),
                next_iam_page: None,
                start_page: PageId::new(1, 800),
                single_page_slots: Vec::new(),
                allocated_extents: vec![gam_ext],
            },
            // Interval 2 on file 1 (skipping interval 1 to test non-contiguous GAMs).
            IamPage {
                allocation_unit_id: au,
                iam_page_id: PageId::new(1, 13),
                next_iam_page: None,
                start_page: PageId::new(1, gam_pages * 2),
                single_page_slots: Vec::new(),
                allocated_extents: vec![gam_ext * 2, gam_ext * 3 - 1],
            },
            // File 2 interval 0.
            IamPage {
                allocation_unit_id: au,
                iam_page_id: PageId::new(2, 10),
                next_iam_page: None,
                start_page: PageId::new(2, 0),
                single_page_slots: Vec::new(),
                allocated_extents: vec![1],
            },
            // File 3 with unaligned start_page = (3, 5) (extent 0) covering page (3, 0).
            IamPage {
                allocation_unit_id: au,
                iam_page_id: PageId::new(3, 10),
                next_iam_page: None,
                start_page: PageId::new(3, 5),
                single_page_slots: Vec::new(),
                allocated_extents: vec![0],
            },
        ];

        // PFS for file 1 interval 0 marks page 16 allocated and page 17 freed (unallocated).
        let pfs1 = PfsPage::parse(&Page::parse(&craft_pfs_page(1, &[16, 40])).expect("pfs1"))
            .expect("parse pfs1");
        let mut pfs_map = PfsMap::default();
        pfs_map.insert(pfs1);

        let probes = [
            (PageId::new(1, 16), 1000u64), // ext 2, PFS allocated -> live
            (PageId::new(1, 17), 2000u64), // ext 2, PFS freed -> not live
            (PageId::new(1, 40), 3000u64), // ext 5 on second start_page=(1,0) IAM -> live
            (PageId::new(1, gam_pages - 1), 4000u64), // ext gam_ext-1 boundary -> live
            (PageId::new(1, gam_pages), 5000u64), // ext gam_ext on staggered IAM -> live
            (PageId::new(1, gam_pages + 800), 6000u64), // ext gam_ext+100 (outside staggered IAM) -> not live
            (PageId::new(1, gam_pages * 2), 7000u64),   // ext 2*gam_ext on interval 2 -> live
            (PageId::new(1, gam_pages * 2 + 3), 8000u64), // cross-interval single-page slot -> live
            (PageId::new(1, gam_pages * 3 - 1), 9000u64), // ext 3*gam_ext-1 boundary -> live
            (PageId::new(1, gam_pages * 3), 10000u64), // ext 3*gam_ext beyond interval 2 -> not live
            (PageId::new(2, 8), 11000u64),             // file 2 ext 1 -> live
            (PageId::new(2, 25), 12000u64),            // cross-file single-page slot -> live
            (PageId::new(2, 32), 13000u64),            // file 2 unallocated ext -> not live
            (PageId::new(3, 0), 14000u64), // unaligned start_page (3,5) covers (3,0) -> live
            (PageId::new(3, 8), 15000u64), // file 3 ext 1 not allocated -> not live
        ];

        let index = AllocationIndex::from_parts(iams, pfs_map, probes.to_vec());

        for (pid, off) in probes {
            for target_au in [au, au_no_iam] {
                assert_eq!(
                    index.is_live_page(target_au, pid, off),
                    is_live_page_linear(&index, target_au, pid, off),
                    "parity mismatch for au={target_au} pid={pid:?}"
                );
                // Wrong mtf_offset (superseded copy) must always be false.
                assert!(!index.is_live_page(target_au, pid, off + 1));
            }
        }
        assert!(index.is_live_page(au, PageId::new(1, 16), 1000));
        assert!(!index.is_live_page(au, PageId::new(1, 17), 2000));
        assert!(index.is_live_page(au, PageId::new(1, 40), 3000));
        assert!(index.is_live_page(au, PageId::new(1, gam_pages - 1), 4000));
        assert!(index.is_live_page(au, PageId::new(1, gam_pages), 5000));
        assert!(!index.is_live_page(au, PageId::new(1, gam_pages + 800), 6000));
        assert!(index.is_live_page(au, PageId::new(1, gam_pages * 2 + 3), 8000));
        assert!(index.is_live_page(au, PageId::new(2, 25), 12000));
        assert!(index.is_live_page(au, PageId::new(3, 0), 14000));
        assert!(index.is_live_page(au_no_iam, PageId::new(2, 32), 13000));
    }

    #[test]
    fn is_live_page_drops_freed_and_superseded_iam_single_page_slots() {
        // IAM page (1, 10) is live and appears twice (slot 20 superseded by slot 21).
        // IAM page (1, 11) is freed in PFS (its slot 22 must not be indexed).
        let pfs = craft_pfs_page(1, &[10, 20, 21, 22]);
        let iam10_old =
            craft_iam_page(1, 10, 500, 1, PageId::new(1, 0), &[PageId::new(1, 20)], &[]);
        let iam10_new =
            craft_iam_page(1, 10, 500, 1, PageId::new(1, 0), &[PageId::new(1, 21)], &[]);
        let iam11_freed =
            craft_iam_page(1, 11, 500, 1, PageId::new(1, 0), &[PageId::new(1, 22)], &[]);

        let mut builder = AllocationIndexBuilder::new();
        for (i, raw) in [&pfs, &iam10_old, &iam10_new, &iam11_freed]
            .into_iter()
            .enumerate()
        {
            let page = Page::parse(raw).expect("valid page");
            builder
                .observe_page((i as u64) * PAGE_SIZE as u64, &page)
                .expect("observe");
        }
        let au = IamPage::parse(&Page::parse(&iam10_new).expect("iam"))
            .expect("parse")
            .allocation_unit_id;
        let base_off = 4 * PAGE_SIZE as u64;
        for (j, pid) in [20i32, 21, 22].into_iter().enumerate() {
            let mut data_raw = [0u8; PAGE_SIZE];
            data_raw[0] = 1;
            data_raw[1] = 1; // Data
            data_raw[32..36].copy_from_slice(&pid.to_le_bytes());
            data_raw[36..38].copy_from_slice(&1i16.to_le_bytes());
            builder
                .observe_page(
                    base_off + (j as u64) * PAGE_SIZE as u64,
                    &Page::parse(&data_raw).expect("data"),
                )
                .expect("observe data");
        }
        let index = builder.finish(None);

        assert!(!index.is_live_page(au, PageId::new(1, 20), base_off));
        assert!(index.is_live_page(au, PageId::new(1, 21), base_off + PAGE_SIZE as u64));
        assert!(!index.is_live_page(au, PageId::new(1, 22), base_off + 2 * PAGE_SIZE as u64));
    }

    #[test]
    fn iam_pages_covering_extent_slices_to_covering_gam_interval_at_scale() {
        let gam_ext = IAM_GAM_INTERVAL_EXTENTS;
        let gam_pages = i32::try_from(gam_ext * PAGES_PER_EXTENT_U64).expect("i32");
        let au = 777u64;
        let intervals = 256usize;

        let mut iams = Vec::with_capacity(intervals + 1);
        let mut offsets = Vec::with_capacity(intervals * 2);
        for idx in 0..intervals {
            let interval_idx = u64::try_from(idx).expect("u64");
            let interval_num = i32::try_from(idx).expect("i32");
            let base_ext = interval_idx * gam_ext;
            let start_pg = interval_num * gam_pages;
            iams.push(IamPage {
                allocation_unit_id: au,
                iam_page_id: PageId::new(1, start_pg + 1),
                next_iam_page: None,
                start_page: PageId::new(1, start_pg),
                single_page_slots: Vec::new(),
                allocated_extents: vec![base_ext + 4, base_ext + gam_ext - 1],
            });
            offsets.push((PageId::new(1, start_pg + 32), (interval_idx * 2) * 8192));
            offsets.push((PageId::new(1, start_pg + 48), (interval_idx * 2 + 1) * 8192));
        }
        // Add an overlapping IAM page at interval 100.
        iams.push(IamPage {
            allocation_unit_id: au,
            iam_page_id: PageId::new(1, 100 * gam_pages + 2),
            next_iam_page: None,
            start_page: PageId::new(1, 100 * gam_pages),
            single_page_slots: Vec::new(),
            allocated_extents: vec![100 * gam_ext + 6],
        });

        let index = AllocationIndex::from_parts(iams, PfsMap::default(), offsets);
        let au_iams = index.iam_pages_for_au(au);
        assert_eq!(au_iams.len(), intervals + 1);

        for idx in 0..intervals {
            let interval_idx = u64::try_from(idx).expect("u64");
            let interval_num = i32::try_from(idx).expect("i32");
            let base_ext = interval_idx * gam_ext;
            let covering = iam_pages_covering_extent(au_iams, 1, base_ext + 4);
            let expected_len = if idx == 100 { 2 } else { 1 };
            assert_eq!(covering.len(), expected_len);

            let live_pid = PageId::new(1, interval_num * gam_pages + 32);
            let live_off = (interval_idx * 2) * 8192;
            assert!(index.is_live_page(au, live_pid, live_off));
            assert_eq!(
                index.is_live_page(au, live_pid, live_off),
                is_live_page_linear(&index, au, live_pid, live_off)
            );

            let other_pid = PageId::new(1, interval_num * gam_pages + 48);
            let other_off = (interval_idx * 2 + 1) * 8192;
            let expected_other = idx == 100;
            assert_eq!(index.is_live_page(au, other_pid, other_off), expected_other);
        }
        assert_eq!(iam_pages_covering_extent(au_iams, 2, 0), []);
    }

    #[test]
    fn allocation_index_builder_budgets_iam_single_page_slots_index() {
        let slots: Vec<PageId> = (0..IAM_SINGLE_PAGE_SLOTS)
            .map(|i| PageId::new(1, 100 + i32::try_from(i).expect("i32")))
            .collect();
        let raw_with_slots = craft_iam_page(1, 10, 333, 1, PageId::new(1, 0), &slots, &[]);
        let raw_no_slots = craft_iam_page(1, 10, 333, 1, PageId::new(1, 0), &[], &[]);

        let budget_slots = Arc::new(ByteBudget::new(64 * 1024).expect("budget"));
        let mut builder_slots = AllocationIndexBuilder::with_budget(Arc::clone(&budget_slots));
        builder_slots
            .observe_page(0, &Page::parse(&raw_with_slots).expect("iam"))
            .expect("observe with slots");

        let budget_empty = Arc::new(ByteBudget::new(64 * 1024).expect("budget"));
        let mut builder_empty = AllocationIndexBuilder::with_budget(Arc::clone(&budget_empty));
        builder_empty
            .observe_page(0, &Page::parse(&raw_no_slots).expect("iam"))
            .expect("observe without slots");

        let expected_extra = IAM_SINGLE_PAGE_SLOTS
            * (std::mem::size_of::<PageId>() + std::mem::size_of::<(u64, PageId)>());
        assert_eq!(
            budget_slots.stats().in_use - budget_empty.stats().in_use,
            expected_extra
        );

        let idx = builder_slots.finish(None);
        assert_eq!(idx.single_page_slots.len(), IAM_SINGLE_PAGE_SLOTS);
        assert_eq!(budget_slots.stats().in_use, 0);
        drop(builder_empty.finish(None));
        assert_eq!(budget_empty.stats().in_use, 0);
    }
}
