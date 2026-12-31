//! Fuzzy-backup page-LSN measurement for SQL Server `.bak` files.
//!
//! Because SQL Server performs online backups concurrently with active transactions, data pages
//! copied during the backup window can carry a [`PageLsn`] greater than the backup's checkpoint
//! LSN (`dbi_checkptLSN` on boot page `(1:9)`). [`StreamingFuzzyLsnAccumulator`] records the
//! `(min_lsn, max_lsn)` span across scanned pages and flags every page modified after
//! `checkpoint_lsn`, attributing affected tables via their allocation unit IDs so P1 compliance
//! reports can report fuzzy-backup consistency (`docs/plan/04-phases.md` W1.1 &
//! `docs/plan/06-testing.md` §6.1).

use std::collections::{BTreeSet, HashMap, HashSet};

use unbak_core::TableId;

use crate::catalog::DiscoveredBackup;
#[cfg(any(test, feature = "test-support"))]
use crate::error::BakResult;
#[cfg(any(test, feature = "test-support"))]
use crate::page::{PAGE_SIZE, Page, is_zeroed_page};
use crate::page::{PageHeader, PageLsn, PageType};

/// Summary report of page-LSN consistency observed across a SQL Server backup scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FuzzyBackupReport {
    /// Total non-zero database pages inspected.
    pub total_pages: u64,
    /// Number of pages whose `PageHeader::lsn` exceeded `checkpoint_lsn` (modified while the
    /// online backup was in progress).
    pub pages_modified_during_backup: u64,
    /// Reference backup checkpoint LSN (`dbi_checkptLSN`), if available.
    pub checkpoint_lsn: Option<PageLsn>,
    /// Minimum non-zero [`PageLsn`] observed across inspected pages.
    pub min_lsn: Option<PageLsn>,
    /// Maximum non-zero [`PageLsn`] observed across inspected pages.
    pub max_lsn: Option<PageLsn>,
    /// Deterministically sorted list of user tables with at least one data/LOB page modified
    /// after `checkpoint_lsn`.
    pub affected_tables: Vec<TableId>,
}

impl FuzzyBackupReport {
    /// Returns `true` if one or more pages were modified during the backup window.
    #[must_use]
    pub const fn is_fuzzy(&self) -> bool {
        self.pages_modified_during_backup > 0
    }
}

/// Streaming page-LSN accumulator that tracks `(min_lsn, max_lsn)` and fuzzy-page counts without
/// retaining raw page data.
#[cfg(any(test, feature = "test-support"))]
#[derive(Debug, Clone)]
pub struct FuzzyLsnTracker {
    checkpoint_lsn: Option<PageLsn>,
    au_to_table: HashMap<u64, TableId>,
    total_pages: u64,
    pages_modified_during_backup: u64,
    min_lsn: Option<PageLsn>,
    max_lsn: Option<PageLsn>,
    affected_tables: BTreeSet<TableId>,
}

#[cfg(any(test, feature = "test-support"))]
impl FuzzyLsnTracker {
    /// Construct a tracker with an optional reference `checkpoint_lsn` and no table attribution.
    #[must_use]
    pub fn new(checkpoint_lsn: Option<PageLsn>) -> Self {
        Self {
            checkpoint_lsn,
            au_to_table: HashMap::new(),
            total_pages: 0,
            pages_modified_during_backup: 0,
            min_lsn: None,
            max_lsn: None,
            affected_tables: BTreeSet::new(),
        }
    }

    /// Construct a tracker with an explicit allocation-unit-to-table lookup map.
    #[must_use]
    pub fn with_allocation_units(
        checkpoint_lsn: Option<PageLsn>,
        au_to_table: HashMap<u64, TableId>,
    ) -> Self {
        Self {
            checkpoint_lsn,
            au_to_table,
            total_pages: 0,
            pages_modified_during_backup: 0,
            min_lsn: None,
            max_lsn: None,
            affected_tables: BTreeSet::new(),
        }
    }

    /// Construct a tracker pre-populated with allocation units and `checkpoint_lsn` from a
    /// [`DiscoveredBackup`], with an optional `override_checkpoint_lsn`.
    #[must_use]
    pub fn from_discovered(
        discovered: &DiscoveredBackup,
        override_checkpoint_lsn: Option<PageLsn>,
    ) -> Self {
        let mut au_to_table = HashMap::new();
        for (table_id, layout) in &discovered.layouts {
            for &auid in &layout.allocation_unit_ids {
                au_to_table.insert(auid, table_id.clone());
            }
            for &auid in &layout.lob_allocation_unit_ids {
                au_to_table.insert(auid, table_id.clone());
            }
        }
        let cp = override_checkpoint_lsn.or(discovered.checkpoint_lsn);
        Self::with_allocation_units(cp, au_to_table)
    }

    /// Record a single parsed [`PageHeader`] into the running fuzzy-backup statistics.
    pub fn observe_page(&mut self, header: &PageHeader) {
        self.total_pages = self.total_pages.saturating_add(1);

        if !header.lsn.is_zero() {
            self.min_lsn = Some(match self.min_lsn {
                Some(cur) => cur.min(header.lsn),
                None => header.lsn,
            });
            self.max_lsn = Some(match self.max_lsn {
                Some(cur) => cur.max(header.lsn),
                None => header.lsn,
            });
        }

        if let Some(cp) = self.checkpoint_lsn
            && header.lsn > cp
        {
            self.pages_modified_during_backup = self.pages_modified_during_backup.saturating_add(1);
            if matches!(
                header.page_type,
                PageType::Data | PageType::TextMix | PageType::TextTree
            ) && let Some(table_id) = self.au_to_table.get(&header.allocation_unit_id())
            {
                self.affected_tables.insert(table_id.clone());
            }
        }
    }

    /// Consume this tracker and produce the final deterministic [`FuzzyBackupReport`].
    #[must_use]
    pub fn finish(self) -> FuzzyBackupReport {
        FuzzyBackupReport {
            total_pages: self.total_pages,
            pages_modified_during_backup: self.pages_modified_during_backup,
            checkpoint_lsn: self.checkpoint_lsn,
            min_lsn: self.min_lsn,
            max_lsn: self.max_lsn,
            affected_tables: self.affected_tables.into_iter().collect(),
        }
    }
}

/// Streaming page-LSN accumulator for single-pass backup metadata scans where pages may appear
/// before boot page `(1:9)` or before system catalog discovery completes.
///
/// Never retains raw 8 KiB page bytes:
/// - Before `checkpoint_lsn` is discovered on boot page `(1:9)`, records lightweight
///   `(PageLsn, Option<au_id>)` summaries for non-zero LSN pages.
/// - As soon as [`Self::set_checkpoint_lsn`] is called, drains and frees the pre-boot summary
///   buffer and tracks `pages_modified_during_backup` and `modified_aus` in O(1) per page.
/// - At [`Self::finish`], attributes `modified_aus` to user tables from [`DiscoveredBackup`].
#[derive(Debug, Default, Clone)]
pub struct StreamingFuzzyLsnAccumulator {
    checkpoint_lsn: Option<PageLsn>,
    total_pages: u64,
    pages_modified_during_backup: u64,
    min_lsn: Option<PageLsn>,
    max_lsn: Option<PageLsn>,
    pre_boot_pages: Vec<(PageLsn, Option<u64>)>,
    modified_aus: HashSet<u64>,
}

impl StreamingFuzzyLsnAccumulator {
    /// Construct an empty [`StreamingFuzzyLsnAccumulator`].
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a single parsed [`PageHeader`] without requiring `checkpoint_lsn` or catalog
    /// allocation units upfront.
    pub fn observe_page(&mut self, header: &PageHeader) {
        self.total_pages = self.total_pages.saturating_add(1);

        if header.lsn.is_zero() {
            return;
        }

        self.min_lsn = Some(match self.min_lsn {
            Some(cur) => cur.min(header.lsn),
            None => header.lsn,
        });
        self.max_lsn = Some(match self.max_lsn {
            Some(cur) => cur.max(header.lsn),
            None => header.lsn,
        });

        let data_or_lob_au = matches!(
            header.page_type,
            PageType::Data | PageType::TextMix | PageType::TextTree
        )
        .then(|| header.allocation_unit_id());

        if let Some(cp) = self.checkpoint_lsn {
            if header.lsn > cp {
                self.pages_modified_during_backup =
                    self.pages_modified_during_backup.saturating_add(1);
                if let Some(au_id) = data_or_lob_au {
                    self.modified_aus.insert(au_id);
                }
            }
        } else {
            self.pre_boot_pages.push((header.lsn, data_or_lob_au));
        }
    }

    /// Supply the backup checkpoint LSN as soon as boot page `(1:9)` is observed, immediately
    /// draining and freeing any pre-boot page summaries.
    pub fn set_checkpoint_lsn(&mut self, checkpoint_lsn: PageLsn) {
        if self.checkpoint_lsn.is_some() {
            return;
        }
        self.checkpoint_lsn = Some(checkpoint_lsn);
        for (lsn, data_or_lob_au) in std::mem::take(&mut self.pre_boot_pages) {
            if lsn > checkpoint_lsn {
                self.pages_modified_during_backup =
                    self.pages_modified_during_backup.saturating_add(1);
                if let Some(au_id) = data_or_lob_au {
                    self.modified_aus.insert(au_id);
                }
            }
        }
    }

    /// Consume this accumulator and resolve `affected_tables` against the completed
    /// [`DiscoveredBackup`] catalog.
    #[must_use]
    pub fn finish(
        mut self,
        discovered: &DiscoveredBackup,
        override_checkpoint_lsn: Option<PageLsn>,
    ) -> FuzzyBackupReport {
        if let Some(cp) = override_checkpoint_lsn.or(discovered.checkpoint_lsn) {
            self.set_checkpoint_lsn(cp);
        }

        let mut au_to_table = HashMap::new();
        for (table_id, layout) in &discovered.layouts {
            for &auid in &layout.allocation_unit_ids {
                au_to_table.insert(auid, table_id.clone());
            }
            for &auid in &layout.lob_allocation_unit_ids {
                au_to_table.insert(auid, table_id.clone());
            }
        }

        let mut affected_tables = BTreeSet::new();
        for au_id in self.modified_aus {
            if let Some(table_id) = au_to_table.get(&au_id) {
                affected_tables.insert(table_id.clone());
            }
        }

        FuzzyBackupReport {
            total_pages: self.total_pages,
            pages_modified_during_backup: self.pages_modified_during_backup,
            checkpoint_lsn: self.checkpoint_lsn,
            min_lsn: self.min_lsn,
            max_lsn: self.max_lsn,
            affected_tables: affected_tables.into_iter().collect(),
        }
    }
}

/// Measure fuzzy-backup LSN consistency across an extracted slice of 8 KiB SQL Server pages.
///
/// # Errors
/// Returns [`crate::BakError::InvalidPage`] if any non-zero 8 KiB page header is malformed.
#[cfg(any(test, feature = "test-support"))]
pub fn measure_fuzzy_backup(
    pages: &[&[u8]],
    discovered: &DiscoveredBackup,
    override_checkpoint_lsn: Option<PageLsn>,
) -> BakResult<FuzzyBackupReport> {
    let mut tracker = FuzzyLsnTracker::from_discovered(discovered, override_checkpoint_lsn);
    for &raw_page in pages {
        if raw_page.len() != PAGE_SIZE || is_zeroed_page(raw_page) {
            continue;
        }
        let page = Page::parse(raw_page)?;
        tracker.observe_page(page.header());
    }
    Ok(tracker.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::parse_page_header;

    fn craft_page_with_lsn(
        page_type: u8,
        obj_id: i32,
        index_id: u16,
        page_id: i32,
        lsn: PageLsn,
    ) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1;
        raw[1] = page_type;
        raw[6..8].copy_from_slice(&index_id.to_le_bytes());
        raw[24..28].copy_from_slice(&obj_id.to_le_bytes());
        raw[32..36].copy_from_slice(&page_id.to_le_bytes());
        raw[36..38].copy_from_slice(&1i16.to_le_bytes());
        raw[40..44].copy_from_slice(&lsn.vlf_seq.to_le_bytes());
        raw[44..48].copy_from_slice(&lsn.block_offset.to_le_bytes());
        raw[48..50].copy_from_slice(&lsn.slot_number.to_le_bytes());
        raw
    }

    #[test]
    fn flags_pages_modified_after_checkpoint_lsn_and_attributes_tables() {
        let cp = PageLsn {
            vlf_seq: 42,
            block_offset: 500,
            slot_number: 1,
        };
        let lsn_before = PageLsn {
            vlf_seq: 42,
            block_offset: 200,
            slot_number: 5,
        };
        let lsn_during = PageLsn {
            vlf_seq: 42,
            block_offset: 750,
            slot_number: 2,
        };

        let p1 = craft_page_with_lsn(1, 222, 256, 336, lsn_before);
        let p2 = craft_page_with_lsn(1, 223, 256, 344, lsn_during);
        let p3 = craft_page_with_lsn(1, 223, 256, 345, lsn_during);

        let h1 = parse_page_header(&p1).expect("h1");
        let h2 = parse_page_header(&p2).expect("h2");
        let h3 = parse_page_header(&p3).expect("h3");

        let mut au_map = HashMap::new();
        au_map.insert(h1.allocation_unit_id(), TableId::new("dbo", "clean_table"));
        au_map.insert(h2.allocation_unit_id(), TableId::new("dbo", "fuzzy_table"));

        let mut tracker = FuzzyLsnTracker::with_allocation_units(Some(cp), au_map);
        tracker.observe_page(&h1);
        tracker.observe_page(&h2);
        tracker.observe_page(&h3);
        let report = tracker.finish();

        assert!(report.is_fuzzy());
        assert_eq!(report.total_pages, 3);
        assert_eq!(report.pages_modified_during_backup, 2);
        assert_eq!(report.min_lsn, Some(lsn_before));
        assert_eq!(report.max_lsn, Some(lsn_during));
        assert_eq!(
            report.affected_tables,
            vec![TableId::new("dbo", "fuzzy_table")]
        );
    }

    #[test]
    fn clean_quiescent_backup_reports_zero_fuzzy_pages() {
        let cp = PageLsn {
            vlf_seq: 50,
            block_offset: 100,
            slot_number: 1,
        };
        let p1 = craft_page_with_lsn(
            1,
            100,
            256,
            10,
            PageLsn {
                vlf_seq: 49,
                block_offset: 999,
                slot_number: 1,
            },
        );
        let h1 = parse_page_header(&p1).expect("h1");
        let mut tracker = FuzzyLsnTracker::new(Some(cp));
        tracker.observe_page(&h1);
        let report = tracker.finish();
        assert!(!report.is_fuzzy());
        assert_eq!(report.pages_modified_during_backup, 0);
        assert_eq!(report.affected_tables, Vec::<TableId>::new());
    }

    #[test]
    fn streaming_accumulator_handles_pages_before_boot_page_identically() {
        let cp = PageLsn {
            vlf_seq: 42,
            block_offset: 500,
            slot_number: 1,
        };
        let lsn_before = PageLsn {
            vlf_seq: 42,
            block_offset: 400,
            slot_number: 1,
        };
        let lsn_during_1 = PageLsn {
            vlf_seq: 42,
            block_offset: 501,
            slot_number: 2,
        };
        let lsn_during_2 = PageLsn {
            vlf_seq: 43,
            block_offset: 10,
            slot_number: 1,
        };

        let p1 = craft_page_with_lsn(1, 100, 256, 10, lsn_before);
        let p2 = craft_page_with_lsn(1, 101, 256, 10, lsn_during_1);
        let p3 = craft_page_with_lsn(3, 102, 256, 10, lsn_during_2);

        let h1 = parse_page_header(&p1).expect("h1");
        let h2 = parse_page_header(&p2).expect("h2");
        let h3 = parse_page_header(&p3).expect("h3");

        let table_id = TableId::new("dbo", "pre_boot_tbl");
        let mut au_map = HashMap::new();
        au_map.insert(h1.allocation_unit_id(), table_id.clone());

        let mut layouts = std::collections::BTreeMap::new();
        layouts.insert(
            table_id.clone(),
            crate::catalog::TablePhysicalLayout {
                table_id,
                object_id: 100,
                allocation_unit_ids: vec![h1.allocation_unit_id()],
                lob_allocation_unit_ids: Vec::new(),
                columns: Vec::new(),
                data_compressed: false,
            },
        );
        let discovered = DiscoveredBackup {
            skipped_columns: Vec::new(),
            catalog: unbak_core::Catalog {
                source_kind: "mssql-bak".to_owned(),
                database_name: None,
                snapshot_id: None,
                tables: Vec::new(),
            },
            layouts,
            checkpoint_lsn: Some(cp),
        };

        // Reference tracker knows checkpoint LSN upfront.
        let mut expected_tracker = FuzzyLsnTracker::with_allocation_units(Some(cp), au_map);
        expected_tracker.observe_page(&h1);
        expected_tracker.observe_page(&h2);
        expected_tracker.observe_page(&h3);
        let expected = expected_tracker.finish();

        // Streaming accumulator sees p1 and p2 BEFORE boot page (checkpoint LSN), and p3 AFTER.
        let mut acc = StreamingFuzzyLsnAccumulator::new();
        acc.observe_page(&h1);
        acc.observe_page(&h2);
        acc.set_checkpoint_lsn(cp);
        acc.observe_page(&h3);
        let actual = acc.finish(&discovered, None);

        assert_eq!(actual, expected);
    }
}
