//! Clean-room SQL Server Differential Backup Overlay (`DCM` `m_type == 16` + `diff_base_lsn`
//! chain validation).
//!
//! Reference:
//! - Microsoft SQL Server Storage Engine Documentation (*Pages and Extents Architecture Guide* —
//!   Differential Changed Map `DCM`, *Differential Backups* — `differential_base_lsn` continuity).
//! - Clean-room binary verification of DCM (`m_type == 16`, page `(1:6)`) and boot page `(1:9)`
//!   (`dbi_checkptLSN` at slot 0 `+348`, `dbi_dbbackupLSN` at slot 0 `+372`) on synthetic
//!   factory backup `p0_none.bak` (ADR 0007).
//!
//! # Fail-Closed Invariants
//! - Both the full base backup and differential backup must carry valid non-zero boot-page LSNs.
//! - The differential backup's `diff_base_lsn` (`dbi_dbbackupLSN`) MUST exactly equal the full
//!   backup's `checkpoint_lsn` (`dbi_checkptLSN`), and `diff_checkpoint_lsn >= base_checkpoint_lsn`.
//!   Any mismatch fails closed with [`BakError::LsnChainMismatch`].
//! - Every data/index/LOB/IAM page overlaid from the differential backup is validated against the
//!   differential backup's `DCM` (`m_type == 16`) extent bitmap for that file's GAM interval.

use std::collections::{BTreeMap, BTreeSet};

use unbak_core::{BudgetPermit, ByteBudget, Error as CoreError};

use crate::error::{BakError, BakResult};
use crate::mtf::extract_mqda_pages;
use crate::page::{PAGE_SIZE, Page, PageLsn, PageType, is_zeroed_page};
use crate::selective::{
    EXTENT_BITMAP_MAX_BYTES, ExtentBitmapLabels, PAGES_PER_EXTENT, PageId,
    decode_slot1_extent_bitmap,
};

/// First DCM (`m_type == 16`) page ID within every database file (`(file_id:6)`).
pub const DCM_FIRST_PAGE_ID: i32 = 6;

/// Number of 8 KiB pages covered by a single GAM/DCM interval (`63,904` extents × `8` pages).
pub const DCM_INTERVAL_PAGES: i32 = 511_232;

/// Number of 8-page extents tracked by one DCM extent bitmap (`7,988 * 8 = 63,904`).
pub const DCM_EXTENTS_PER_PAGE: u64 = 63_904;

/// Maximum extent-bitmap payload bytes in DCM slot 1 (`7,988` bytes).
pub const DCM_BITMAP_MAX_BYTES: usize = EXTENT_BITMAP_MAX_BYTES;

const DCM_BITMAP_LABELS: ExtentBitmapLabels = ExtentBitmapLabels {
    short_header_detail: "DCM slot 1 shorter than 4-byte record header",
    extent_bit_context: "dcm_extent_bit",
    extent_u64_context: "dcm_extent_u64",
    global_extent_context: "dcm_global_extent",
};

/// Boot page `(1:9)` slot 0 offset of `dbi_checkptLSN` (10-byte LSN).
pub const BOOT_CHECKPT_LSN_OFFSET: usize = 348;

/// Boot page `(1:9)` slot 0 offset of `dbi_dbbackupLSN` (10-byte differential base LSN).
pub const BOOT_DIFF_BASE_LSN_OFFSET: usize = 372;

/// Boot page LSN pair used to validate full-to-differential backup chain continuity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BootLsnInfo {
    /// Checkpoint LSN of the backup (`dbi_checkptLSN`).
    pub checkpoint_lsn: PageLsn,
    /// Differential base LSN (`dbi_dbbackupLSN`, matching the full base backup's `checkpoint_lsn`).
    pub diff_base_lsn: PageLsn,
}

/// Parse `dbi_checkptLSN` and `dbi_dbbackupLSN` from a SQL Server database boot page `(1:9)`.
///
/// # Errors
/// Returns [`BakError::InvalidPage`] if `page` is not a valid boot page or slot 0 is truncated.
pub fn parse_boot_lsn_info(page: &Page<'_>) -> BakResult<BootLsnInfo> {
    let hdr = page.header();
    if hdr.page_type != PageType::Boot || hdr.file_id != 1 || hdr.page_id != 9 {
        return Err(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "expected database boot page (1:9) with m_type == 13",
        });
    }
    if hdr.slot_count == 0 {
        return Err(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "boot page has zero slots",
        });
    }
    let slot0 = page.record_slice(0)?.ok_or(BakError::InvalidPage {
        file_id: hdr.file_id,
        page_id: hdr.page_id,
        detail: "boot page slot 0 is empty",
    })?;

    let checkpoint_lsn = read_lsn_at(slot0, BOOT_CHECKPT_LSN_OFFSET, hdr.file_id, hdr.page_id)?;
    let diff_base_lsn = read_lsn_at(slot0, BOOT_DIFF_BASE_LSN_OFFSET, hdr.file_id, hdr.page_id)?;

    Ok(BootLsnInfo {
        checkpoint_lsn,
        diff_base_lsn,
    })
}

fn read_lsn_at(buf: &[u8], offset: usize, file_id: i16, page_id: i32) -> BakResult<PageLsn> {
    let end = offset.checked_add(10).ok_or(BakError::Overflow {
        context: "boot_lsn_end",
    })?;
    let raw = buf.get(offset..end).ok_or(BakError::InvalidPage {
        file_id,
        page_id,
        detail: "boot page slot 0 truncated before LSN field",
    })?;
    Ok(PageLsn {
        vlf_seq: u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]),
        block_offset: u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]),
        slot_number: u16::from_le_bytes([raw[8], raw[9]]),
    })
}

/// Parsed SQL Server Differential Changed Map (`DCM`, `m_type == 16`) page.
///
/// Each bit `b` in slot 1's extent bitmap corresponds to global extent `base_extent + b`
/// (8 pages `[extent * 8 .. extent * 8 + 8)` in `page_id.file_id`). A `1` bit indicates that at
/// least one page in that extent was modified since the last full database backup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffMapPage {
    /// Physical `(file_id, page_id)` of this DCM page (`page_id = 6 + k * 511_232`).
    pub page_id: PageId,
    /// Zero-based GAM interval index (`k = (page_id - 6) / 511_232`).
    pub interval_index: u64,
    /// First global extent ID covered by this DCM page (`interval_index * 63_904`).
    pub base_extent: u64,
    /// Global extent IDs whose DCM bit is set (`1` = changed since full base backup).
    pub changed_extents: BTreeSet<u64>,
}

impl DiffMapPage {
    /// Parse a [`DiffMapPage`] from a validated 8 KiB [`Page`] whose `page_type == PageType::DiffMap`.
    ///
    /// # Errors
    /// Returns [`BakError::InvalidPage`] if `page` is not a valid DCM page or its slot 1 bitmap
    /// header is malformed.
    pub fn parse(page: &Page<'_>) -> BakResult<Self> {
        let hdr = page.header();
        if hdr.page_type != PageType::DiffMap {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "expected DCM page (m_type == 16)",
            });
        }
        if hdr.file_id <= 0 || hdr.page_id < DCM_FIRST_PAGE_ID {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "DCM page has invalid file_id or page_id < 6",
            });
        }
        let delta = hdr
            .page_id
            .checked_sub(DCM_FIRST_PAGE_ID)
            .ok_or(BakError::Overflow {
                context: "dcm_page_delta",
            })?;
        if delta % DCM_INTERVAL_PAGES != 0 {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "DCM page_id is not aligned to 6 + k * 511232 GAM interval",
            });
        }
        if hdr.slot_count < 2 {
            return Err(BakError::InvalidPage {
                file_id: hdr.file_id,
                page_id: hdr.page_id,
                detail: "DCM page requires at least 2 slots (header + extent bitmap)",
            });
        }

        let interval_index =
            u64::try_from(delta / DCM_INTERVAL_PAGES).map_err(|_| BakError::Overflow {
                context: "dcm_interval_index",
            })?;
        let base_extent =
            interval_index
                .checked_mul(DCM_EXTENTS_PER_PAGE)
                .ok_or(BakError::Overflow {
                    context: "dcm_base_extent",
                })?;

        // Slot 1 carries a 4-byte fixed record header followed by up to 7,988 bitmap bytes.
        let slot1 = page.record_slice(1)?.ok_or(BakError::InvalidPage {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            detail: "DCM slot 1 (extent bitmap) is empty",
        })?;
        let page_id = PageId::new(hdr.file_id, hdr.page_id);
        let mut changed_extents = BTreeSet::new();
        decode_slot1_extent_bitmap(
            slot1,
            base_extent,
            page_id,
            &DCM_BITMAP_LABELS,
            &mut changed_extents,
        )?;

        Ok(Self {
            page_id,
            interval_index,
            base_extent,
            changed_extents,
        })
    }

    /// Returns `true` if `extent_id` is marked changed (`1`) in this DCM page.
    #[must_use]
    pub fn is_extent_changed(&self, extent_id: u64) -> bool {
        self.changed_extents.contains(&extent_id)
    }

    /// Returns `true` if `page_num`'s enclosing 8-page extent is marked changed in this DCM page.
    #[must_use]
    pub fn is_page_changed(&self, page_num: i32) -> bool {
        if page_num < 0 {
            return false;
        }
        u64::try_from(page_num / PAGES_PER_EXTENT)
            .is_ok_and(|ext| self.changed_extents.contains(&ext))
    }
}

/// Multi-file, multi-interval index of parsed SQL Server [`DiffMapPage`]s.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DiffMapIndex {
    pages: BTreeMap<(i16, u64), DiffMapPage>,
}

impl DiffMapIndex {
    /// Insert a parsed [`DiffMapPage`], replacing any earlier copy for the same `(file_id, interval)`.
    pub fn insert(&mut self, dcm: DiffMapPage) {
        self.pages
            .insert((dcm.page_id.file_id, dcm.interval_index), dcm);
    }

    /// Number of DCM pages indexed.
    #[must_use]
    pub fn page_count(&self) -> usize {
        self.pages.len()
    }

    /// Total number of changed extents across all indexed DCM pages.
    #[must_use]
    pub fn changed_extent_count(&self) -> usize {
        self.pages.values().map(|p| p.changed_extents.len()).sum()
    }

    /// Returns `true` if this index contains a DCM page covering `page_id`'s `(file_id, interval)`.
    #[must_use]
    pub fn covers_page(&self, page_id: PageId) -> bool {
        let Some(interval) = gam_interval_for_page(page_id.page_id) else {
            return false;
        };
        self.pages.contains_key(&(page_id.file_id, interval))
    }

    /// Returns `Some(true)` if the covering DCM marks `page_id`'s extent changed, `Some(false)`
    /// if the covering DCM marks it unchanged, or `None` if no DCM covers that `(file_id, interval)`.
    #[must_use]
    pub fn is_page_changed(&self, page_id: PageId) -> Option<bool> {
        let interval = gam_interval_for_page(page_id.page_id)?;
        let dcm = self.pages.get(&(page_id.file_id, interval))?;
        Some(dcm.is_page_changed(page_id.page_id))
    }
}

fn gam_interval_for_page(page_num: i32) -> Option<u64> {
    if page_num < 0 {
        return None;
    }
    u64::try_from(page_num / DCM_INTERVAL_PAGES).ok()
}

/// Summary statistics and verified LSN lineage of a [`DifferentialOverlay`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DifferentialOverlayStats {
    /// Total valid pages loaded from the full base backup.
    pub base_pages: usize,
    /// Number of pages from the differential backup overlaid onto the base.
    pub diff_pages_overlaid: usize,
    /// Number of differential pages skipped because the covering DCM bit was `0`.
    pub diff_pages_skipped_by_dcm: usize,
    /// Number of base pages retained untouched because the differential did not replace them.
    pub unchanged_base_pages: usize,
    /// Total changed extents recorded across all DCM (`m_type == 16`) pages in the differential.
    pub dcm_changed_extents: usize,
    /// Verified `dbi_checkptLSN` of the full base backup.
    pub base_checkpoint_lsn: PageLsn,
    /// Verified `dbi_dbbackupLSN` of the differential backup (guaranteed equal to `base_checkpoint_lsn`).
    pub diff_base_lsn: PageLsn,
    /// Verified `dbi_checkptLSN` of the differential backup.
    pub diff_checkpoint_lsn: PageLsn,
}

/// Clean-room overlay combining a full base `.bak` and a differential `.bak` by `(file_id, page_id)`
/// with strict `diff_base_lsn` chain verification and DCM (`m_type == 16`) bitmap validation.
#[derive(Debug, Clone)]
pub struct DifferentialOverlay<'a> {
    pages: BTreeMap<PageId, &'a [u8]>,
    dcm_index: DiffMapIndex,
    stats: DifferentialOverlayStats,
}

impl<'a> DifferentialOverlay<'a> {
    /// Build a validated differential overlay directly from extracted 8 KiB pages of a full base
    /// backup and a differential backup.
    ///
    /// # Errors
    /// Returns:
    /// - [`BakError::LsnChainMismatch`] if either backup is missing a valid boot page `(1:9)`,
    ///   has zero LSNs, has a mismatched `diff_base_lsn != base_checkpoint_lsn`, has a
    ///   differential `checkpoint_lsn < base_checkpoint_lsn`, or omits a DCM page for a file
    ///   interval containing overlaid data/index/LOB/IAM pages.
    /// - [`BakError::InvalidPage`] if any encountered page header or DCM page is malformed.
    #[expect(clippy::too_many_lines)]
    pub fn from_pages(base_pages: &[&'a [u8]], diff_pages: &[&'a [u8]]) -> BakResult<Self> {
        // 1. Validate full base boot page and extract base_checkpoint_lsn.
        let mut base_boot: Option<BootLsnInfo> = None;
        let mut merged: BTreeMap<PageId, &'a [u8]> = BTreeMap::new();

        for &raw in base_pages {
            if raw.len() != PAGE_SIZE || is_zeroed_page(raw) {
                continue;
            }
            let page = Page::parse(raw)?;
            let hdr = page.header();
            if hdr.file_id <= 0 || hdr.page_id < 0 {
                continue;
            }
            if hdr.page_type == PageType::Boot && hdr.file_id == 1 && hdr.page_id == 9 {
                let info = parse_boot_lsn_info(&page)?;
                if let Some(prev) = base_boot
                    && prev != info
                {
                    return Err(BakError::LsnChainMismatch {
                        detail: "conflicting duplicate boot pages (1:9) in full base backup",
                    });
                }
                base_boot = Some(info);
            }
            merged.insert(PageId::new(hdr.file_id, hdr.page_id), raw);
        }

        let base_boot = base_boot.ok_or(BakError::LsnChainMismatch {
            detail: "full base backup is missing boot page (1:9)",
        })?;
        if base_boot.checkpoint_lsn.is_zero() {
            return Err(BakError::LsnChainMismatch {
                detail: "full base backup has zero checkpoint_lsn",
            });
        }

        // 2. Scan differential pages for boot page LSNs and DCM (`m_type == 16`) bitmaps.
        let mut diff_boot: Option<BootLsnInfo> = None;
        let mut dcm_index = DiffMapIndex::default();
        let mut parsed_diff: Vec<(PageId, PageType, &'a [u8])> =
            Vec::with_capacity(diff_pages.len());

        for &raw in diff_pages {
            if raw.len() != PAGE_SIZE || is_zeroed_page(raw) {
                continue;
            }
            let page = Page::parse(raw)?;
            let hdr = page.header();
            if hdr.file_id <= 0 || hdr.page_id < 0 {
                continue;
            }
            if hdr.page_type == PageType::Boot && hdr.file_id == 1 && hdr.page_id == 9 {
                let info = parse_boot_lsn_info(&page)?;
                if let Some(prev) = diff_boot
                    && prev != info
                {
                    return Err(BakError::LsnChainMismatch {
                        detail: "conflicting duplicate boot pages (1:9) in differential backup",
                    });
                }
                diff_boot = Some(info);
            }
            if hdr.page_type == PageType::DiffMap {
                dcm_index.insert(DiffMapPage::parse(&page)?);
            }
            parsed_diff.push((PageId::new(hdr.file_id, hdr.page_id), hdr.page_type, raw));
        }

        let diff_boot = diff_boot.ok_or(BakError::LsnChainMismatch {
            detail: "differential backup is missing boot page (1:9)",
        })?;
        if diff_boot.diff_base_lsn.is_zero() || diff_boot.checkpoint_lsn.is_zero() {
            return Err(BakError::LsnChainMismatch {
                detail: "differential backup has zero diff_base_lsn or checkpoint_lsn",
            });
        }

        // Fail closed on LSN chain discontinuity!
        if diff_boot.diff_base_lsn != base_boot.checkpoint_lsn {
            return Err(BakError::LsnChainMismatch {
                detail: "differential diff_base_lsn does not match full backup checkpoint_lsn",
            });
        }
        if diff_boot.checkpoint_lsn < base_boot.checkpoint_lsn {
            return Err(BakError::LsnChainMismatch {
                detail: "differential checkpoint_lsn precedes full backup checkpoint_lsn",
            });
        }

        // 3. Overlay differential pages onto base by `(file_id, page_id)` respecting DCM bitmaps.
        let base_count = merged.len();
        let mut diff_overlaid_ids: BTreeSet<PageId> = BTreeSet::new();
        let mut diff_pages_skipped_by_dcm = 0usize;

        for (pid, page_type, raw) in parsed_diff {
            let is_always_overlaid_metadata = matches!(
                page_type,
                PageType::Boot
                    | PageType::FileHeader
                    | PageType::Gam
                    | PageType::Sgam
                    | PageType::Pfs
                    | PageType::DiffMap
                    | PageType::MlMap
            );

            if is_always_overlaid_metadata {
                merged.insert(pid, raw);
                diff_overlaid_ids.insert(pid);
            } else {
                match dcm_index.is_page_changed(pid) {
                    Some(true) => {
                        merged.insert(pid, raw);
                        diff_overlaid_ids.insert(pid);
                    }
                    Some(false) => {
                        diff_pages_skipped_by_dcm += 1;
                    }
                    None => {
                        return Err(BakError::LsnChainMismatch {
                            detail: "differential backup missing DCM (m_type == 16) page covering modified extent",
                        });
                    }
                }
            }
        }

        let unchanged_base_pages = merged
            .keys()
            .filter(|pid| !diff_overlaid_ids.contains(pid))
            .count();

        let stats = DifferentialOverlayStats {
            base_pages: base_count,
            diff_pages_overlaid: diff_overlaid_ids.len(),
            diff_pages_skipped_by_dcm,
            unchanged_base_pages,
            dcm_changed_extents: dcm_index.changed_extent_count(),
            base_checkpoint_lsn: base_boot.checkpoint_lsn,
            diff_base_lsn: diff_boot.diff_base_lsn,
            diff_checkpoint_lsn: diff_boot.checkpoint_lsn,
        };

        Ok(Self {
            pages: merged,
            dcm_index,
            stats,
        })
    }

    /// Build a validated differential overlay directly from uncompressed MTF streams of a full
    /// base `.bak` and a differential `.bak`.
    ///
    /// # Errors
    /// Returns [`BakError`] if MTF extraction fails or LSN / DCM validation fails.
    pub fn from_mtf_streams(base_mtf: &'a [u8], diff_mtf: &'a [u8]) -> BakResult<Self> {
        let base_pages = extract_mqda_pages(base_mtf)?;
        let diff_pages = extract_mqda_pages(diff_mtf)?;
        Self::from_pages(&base_pages, &diff_pages)
    }

    /// Borrow all overlaid 8 KiB pages in deterministic `(file_id, page_id)` order.
    ///
    /// Suitable for passing directly into [`crate::discover_catalog`] and page decoders.
    #[must_use]
    pub fn merged_pages(&self) -> Vec<&'a [u8]> {
        self.pages.values().copied().collect()
    }

    /// Look up a single overlaid 8 KiB page by [`PageId`].
    #[must_use]
    pub fn get_page(&self, page_id: PageId) -> Option<&'a [u8]> {
        self.pages.get(&page_id).copied()
    }

    /// Borrow the parsed [`DiffMapIndex`] extracted from the differential backup.
    #[must_use]
    pub fn dcm_index(&self) -> &DiffMapIndex {
        &self.dcm_index
    }

    /// Return overlay statistics and verified LSN chain metadata.
    #[must_use]
    pub const fn stats(&self) -> DifferentialOverlayStats {
        self.stats
    }

    /// Materialize all overlaid 8 KiB pages into a contiguous `ByteBudget`-accounted buffer.
    ///
    /// # Errors
    /// Returns [`BakError::Core`] (`BudgetExceeded`) if `budget` cannot accommodate the merged
    /// page bytes, or [`BakError::Overflow`] if byte count overflows `usize`.
    pub fn materialize_pages_budgeted(
        &self,
        budget: &ByteBudget,
    ) -> BakResult<(Vec<u8>, BudgetPermit)> {
        let total_bytes = self
            .pages
            .len()
            .checked_mul(PAGE_SIZE)
            .ok_or(BakError::Overflow {
                context: "differential_materialize_bytes",
            })?;
        let permit = budget
            .try_acquire(total_bytes)?
            .ok_or(CoreError::BudgetExceeded {
                requested: total_bytes,
                capacity: budget.capacity(),
            })?;
        let mut out = Vec::with_capacity(total_bytes);
        for &raw in self.pages.values() {
            out.extend_from_slice(raw);
        }
        Ok((out, permit))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::parse_record;
    use crate::values::decode_int;

    fn craft_boot_page(checkpoint_lsn: PageLsn, diff_base_lsn: PageLsn) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 13; // PageType::Boot
        raw[22..24].copy_from_slice(&1u16.to_le_bytes());
        raw[32..36].copy_from_slice(&9i32.to_le_bytes());
        raw[36..38].copy_from_slice(&1i16.to_le_bytes());
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());

        // Write `dbi_checkptLSN` at slot0 + 348 and `dbi_dbbackupLSN` at slot0 + 372.
        let s0 = 96;
        raw[s0 + BOOT_CHECKPT_LSN_OFFSET..s0 + BOOT_CHECKPT_LSN_OFFSET + 4]
            .copy_from_slice(&checkpoint_lsn.vlf_seq.to_le_bytes());
        raw[s0 + BOOT_CHECKPT_LSN_OFFSET + 4..s0 + BOOT_CHECKPT_LSN_OFFSET + 8]
            .copy_from_slice(&checkpoint_lsn.block_offset.to_le_bytes());
        raw[s0 + BOOT_CHECKPT_LSN_OFFSET + 8..s0 + BOOT_CHECKPT_LSN_OFFSET + 10]
            .copy_from_slice(&checkpoint_lsn.slot_number.to_le_bytes());

        raw[s0 + BOOT_DIFF_BASE_LSN_OFFSET..s0 + BOOT_DIFF_BASE_LSN_OFFSET + 4]
            .copy_from_slice(&diff_base_lsn.vlf_seq.to_le_bytes());
        raw[s0 + BOOT_DIFF_BASE_LSN_OFFSET + 4..s0 + BOOT_DIFF_BASE_LSN_OFFSET + 8]
            .copy_from_slice(&diff_base_lsn.block_offset.to_le_bytes());
        raw[s0 + BOOT_DIFF_BASE_LSN_OFFSET + 8..s0 + BOOT_DIFF_BASE_LSN_OFFSET + 10]
            .copy_from_slice(&diff_base_lsn.slot_number.to_le_bytes());

        raw
    }

    fn craft_dcm_page(file_id: i16, page_id: i32, changed_extents: &[usize]) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 16; // PageType::DiffMap
        raw[22..24].copy_from_slice(&2u16.to_le_bytes());
        raw[32..36].copy_from_slice(&page_id.to_le_bytes());
        raw[36..38].copy_from_slice(&file_id.to_le_bytes());
        // Slot 0 @ 96 (94 bytes), Slot 1 @ 190 (4 + 7988 = 7992 bytes).
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        raw[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&190u16.to_le_bytes());
        raw[98..100].copy_from_slice(&94u16.to_le_bytes());
        raw[192..194].copy_from_slice(&7992u16.to_le_bytes());
        for &ext in changed_extents {
            raw[194 + ext / 8] |= 1u8 << (ext % 8);
        }
        raw
    }

    fn craft_int_data_page(
        file_id: i16,
        page_id: i32,
        lsn: PageLsn,
        value: i32,
    ) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = 1; // PageType::Data
        raw[22..24].copy_from_slice(&1u16.to_le_bytes());
        raw[24..28].copy_from_slice(&1000i32.to_le_bytes()); // m_objId
        raw[32..36].copy_from_slice(&page_id.to_le_bytes());
        raw[36..38].copy_from_slice(&file_id.to_le_bytes());
        raw[40..44].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
        raw[44..48].copy_from_slice(&lsn.block_offset.to_le_bytes());
        raw[48..50].copy_from_slice(&lsn.slot_number.to_le_bytes());
        raw[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());

        // Single fixed 4-byte `int` primary record at offset 96:
        // status_a=0x10 (NULL bitmap present), status_b=0x00, fixed_len=8, int_val, num_cols=1, null_bmp=0
        let rec = &mut raw[96..107];
        rec[0] = 0x10;
        rec[1] = 0x00;
        rec[2..4].copy_from_slice(&8u16.to_le_bytes());
        rec[4..8].copy_from_slice(&value.to_le_bytes());
        rec[8..10].copy_from_slice(&1u16.to_le_bytes());
        rec[10] = 0x00;
        raw
    }

    fn read_single_int(raw_page: &[u8]) -> i32 {
        let page = Page::parse(raw_page).expect("valid page");
        let rec_bytes = page.record_slice(0).expect("slot0").expect("present");
        let rec = parse_record(rec_bytes, 1, page.header().page_id, 0).expect("parse rec");
        decode_int(rec.fixed_slice(4, 4).expect("slice"), "val").expect("int")
    }

    #[test]
    fn parses_dcm_page_and_tracks_changed_extents() {
        let dcm_raw = craft_dcm_page(1, 6, &[0, 13, 42]);
        let dcm = DiffMapPage::parse(&Page::parse(&dcm_raw).expect("page")).expect("dcm");
        assert_eq!(dcm.base_extent, 0);
        assert!(dcm.is_extent_changed(0));
        assert!(dcm.is_extent_changed(13));
        assert!(dcm.is_extent_changed(42));
        assert!(!dcm.is_extent_changed(12));
        assert!(dcm.is_page_changed(104)); // extent 13 = pages 104..112
        assert!(!dcm.is_page_changed(96)); // extent 12 = pages 96..104

        // Misaligned DCM page_id must be rejected.
        let bad_dcm = craft_dcm_page(1, 7, &[1]);
        assert!(matches!(
            DiffMapPage::parse(&Page::parse(&bad_dcm).expect("page")),
            Err(BakError::InvalidPage { .. })
        ));
    }

    #[test]
    fn overlays_changed_diff_pages_preserves_unchanged_base_and_enforces_dcm() {
        let lsn_full = PageLsn {
            vlf_seq: 42,
            block_offset: 500,
            slot_number: 1,
        };
        let lsn_diff = PageLsn {
            vlf_seq: 42,
            block_offset: 900,
            slot_number: 1,
        };

        // Full base backup has:
        // - boot page (1:9) @ lsn_full
        // - page (1:96)  [extent 12] value = 100 (unchanged in diff)
        // - page (1:104) [extent 13] value = 200 (updated in diff -> 299)
        let base_boot = craft_boot_page(lsn_full, lsn_full);
        let base_p96 = craft_int_data_page(1, 96, lsn_full, 100);
        let base_p104 = craft_int_data_page(1, 104, lsn_full, 200);

        // Differential backup has:
        // - boot page (1:9): checkpoint = lsn_diff, diff_base_lsn = lsn_full (MATCHES!)
        // - DCM page (1:6): ONLY extent 13 (page 104) and extent 14 (page 112) marked changed!
        // - updated page (1:104) value = 299
        // - newly allocated page (1:112) [extent 14] value = 350
        // - stale page (1:96) whose extent 12 is NOT set in DCM -> skipped by DCM!
        let diff_boot = craft_boot_page(lsn_diff, lsn_full);
        let diff_dcm = craft_dcm_page(1, 6, &[13, 14]);
        let diff_p104 = craft_int_data_page(1, 104, lsn_diff, 299);
        let diff_p112 = craft_int_data_page(1, 112, lsn_diff, 350);
        let stale_p96 = craft_int_data_page(1, 96, lsn_diff, 999);

        let overlay = DifferentialOverlay::from_pages(
            &[&base_boot, &base_p96, &base_p104],
            &[&diff_boot, &diff_dcm, &diff_p104, &diff_p112, &stale_p96],
        )
        .expect("valid differential overlay");

        assert_eq!(
            read_single_int(overlay.get_page(PageId::new(1, 96)).expect("p96")),
            100,
            "unchanged base page must be preserved when DCM bit is 0"
        );
        assert_eq!(
            read_single_int(overlay.get_page(PageId::new(1, 104)).expect("p104")),
            299,
            "modified diff page in DCM-marked extent must overlay base page"
        );
        assert_eq!(
            read_single_int(overlay.get_page(PageId::new(1, 112)).expect("p112")),
            350,
            "newly allocated diff page in DCM-marked extent must be added"
        );

        let stats = overlay.stats();
        assert_eq!(stats.base_pages, 3);
        assert_eq!(stats.diff_pages_overlaid, 4); // boot, dcm, p104, p112
        assert_eq!(stats.diff_pages_skipped_by_dcm, 1); // stale_p96
        assert_eq!(stats.unchanged_base_pages, 1); // base_p96
        assert_eq!(stats.dcm_changed_extents, 2);

        // Verify budgeted materialization accounts for exact bytes and releases cleanly.
        let budget = ByteBudget::new(1024 * 1024).expect("budget");
        let (buf, permit) = overlay
            .materialize_pages_budgeted(&budget)
            .expect("materialize");
        assert_eq!(buf.len(), 5 * PAGE_SIZE);
        assert_eq!(permit.bytes(), 5 * PAGE_SIZE);
        drop(permit);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn rejects_mismatched_diff_base_lsn_and_missing_dcm_fail_closed() {
        let lsn_full_a = PageLsn {
            vlf_seq: 10,
            block_offset: 100,
            slot_number: 1,
        };
        let lsn_full_b = PageLsn {
            vlf_seq: 10,
            block_offset: 200,
            slot_number: 1,
        };
        let lsn_diff = PageLsn {
            vlf_seq: 10,
            block_offset: 300,
            slot_number: 1,
        };

        let base_boot = craft_boot_page(lsn_full_a, lsn_full_a);
        let diff_boot_wrong_base = craft_boot_page(lsn_diff, lsn_full_b);
        let diff_dcm = craft_dcm_page(1, 6, &[13]);
        let diff_p104 = craft_int_data_page(1, 104, lsn_diff, 42);

        // Mismatched diff_base_lsn fails closed!
        assert!(matches!(
            DifferentialOverlay::from_pages(
                &[&base_boot],
                &[&diff_boot_wrong_base, &diff_dcm, &diff_p104],
            ),
            Err(BakError::LsnChainMismatch { .. })
        ));

        // Differential checkpoint LSN earlier than base checkpoint LSN fails closed!
        let diff_boot_backwards = craft_boot_page(
            PageLsn {
                vlf_seq: 9,
                block_offset: 999,
                slot_number: 1,
            },
            lsn_full_a,
        );
        assert!(matches!(
            DifferentialOverlay::from_pages(&[&base_boot], &[&diff_boot_backwards, &diff_dcm]),
            Err(BakError::LsnChainMismatch { .. })
        ));

        // Missing DCM page covering a modified differential data page fails closed!
        let diff_boot_ok = craft_boot_page(lsn_diff, lsn_full_a);
        assert!(matches!(
            DifferentialOverlay::from_pages(&[&base_boot], &[&diff_boot_ok, &diff_p104]),
            Err(BakError::LsnChainMismatch { .. })
        ));

        // Identical duplicate boot pages (as emitted by SQL Server backup tail copies) succeed.
        assert!(
            DifferentialOverlay::from_pages(
                &[&base_boot, &base_boot],
                &[&diff_boot_ok, &diff_boot_ok, &diff_dcm, &diff_p104],
            )
            .is_ok()
        );

        // Conflicting duplicate boot pages (1:9) fail closed in both base and diff!
        let conflicting_base_boot = craft_boot_page(lsn_full_b, lsn_full_b);
        assert!(matches!(
            DifferentialOverlay::from_pages(
                &[&base_boot, &conflicting_base_boot],
                &[&diff_boot_ok, &diff_dcm],
            ),
            Err(BakError::LsnChainMismatch {
                detail: "conflicting duplicate boot pages (1:9) in full base backup"
            })
        ));
        assert!(matches!(
            DifferentialOverlay::from_pages(
                &[&base_boot],
                &[&diff_boot_ok, &diff_boot_wrong_base, &diff_dcm],
            ),
            Err(BakError::LsnChainMismatch {
                detail: "conflicting duplicate boot pages (1:9) in differential backup"
            })
        ));
    }

    #[test]
    fn dcm_slot1_extent_bitmap_handles_header_clamp_and_zero_skip() {
        // 1. Truncated slot 1 header (< 4 bytes before the 2-slot array at 8188).
        let mut short_hdr = craft_dcm_page(1, 6, &[]);
        short_hdr[PAGE_SIZE - 4..PAGE_SIZE - 2].copy_from_slice(&8185u16.to_le_bytes());
        assert!(matches!(
            DiffMapPage::parse(&Page::parse(&short_hdr).expect("page")),
            Err(BakError::InvalidPage {
                file_id: 1,
                page_id: 6,
                detail: "DCM slot 1 shorter than 4-byte record header",
            })
        ));

        // 2. declared_len <= 4 returns an empty set even when trailing bytes are non-zero.
        for declared_len in [0u16, 3, 4] {
            let mut empty_len = craft_dcm_page(1, 6, &[0, 17]);
            empty_len[192..194].copy_from_slice(&declared_len.to_le_bytes());
            let dcm = DiffMapPage::parse(&Page::parse(&empty_len).expect("page")).expect("dcm");
            assert_eq!(dcm.changed_extents, BTreeSet::new());
        }

        // 3. Payloads exceeding 7988 bytes are clamped to 4 + DCM_BITMAP_MAX_BYTES, while
        //    sparse zero bytes between set bits are skipped.
        let last_valid_extent = DCM_BITMAP_MAX_BYTES * 8 - 1;
        let mut clamped = craft_dcm_page(1, 6 + DCM_INTERVAL_PAGES, &[2, 96, last_valid_extent]);
        clamped[192..194].copy_from_slice(&u16::MAX.to_le_bytes());
        clamped[194 + DCM_BITMAP_MAX_BYTES] = 0xFF;
        clamped[194 + DCM_BITMAP_MAX_BYTES + 1] = 0xFF;
        let dcm = DiffMapPage::parse(&Page::parse(&clamped).expect("page")).expect("dcm");
        assert_eq!(dcm.base_extent, DCM_EXTENTS_PER_PAGE);
        assert_eq!(
            dcm.changed_extents,
            BTreeSet::from([
                DCM_EXTENTS_PER_PAGE + 2,
                DCM_EXTENTS_PER_PAGE + 96,
                DCM_EXTENTS_PER_PAGE + last_valid_extent as u64,
            ])
        );
    }

    #[test]
    fn dcm_slot1_extent_bitmap_rejects_global_extent_overflow() {
        let mut slot1 = vec![0u8; 4 + DCM_BITMAP_MAX_BYTES + 8];
        slot1[2..4].copy_from_slice(&u16::MAX.to_le_bytes());
        slot1[4] = 1u8 << 1;
        let mut out = BTreeSet::new();
        let err = decode_slot1_extent_bitmap(
            &slot1,
            u64::MAX,
            PageId::new(1, 6),
            &DCM_BITMAP_LABELS,
            &mut out,
        )
        .expect_err("expected global_ext overflow");
        assert!(matches!(
            err,
            BakError::Overflow {
                context: "dcm_global_extent"
            }
        ));
    }
}
