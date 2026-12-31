//! Clean-room automatic SQL Server system catalog discovery directly from `.bak` pages.
//!
//! Discovers the database name, schemas, user tables, columns, primary keys, row counts, and
//! physical rowset layouts by decoding SQL Server's internal system base tables straight from
//! the backup's 8 KiB pages:
//! - Boot page `(1:9)` (`PageType::Boot`) -> database name (`dbi_dbname`)
//! - `sys.sysowners` (`m_objId = 27, m_indexId = 1`) -> schema names
//! - `sys.sysschobjs` (`m_objId = 34, m_indexId = 1`) -> user tables (`type == "U "`)
//! - `sys.sysrowsets` (`m_objId = 5, m_indexId = 0`) -> rowset / HOBT IDs and row counts
//! - `sys.sysallocunits` (`m_objId = 7, m_indexId = 0`) -> `IN_ROW_DATA` allocation unit IDs
//! - `sys.syscolpars` (`m_objId = 41, m_indexId = 1`) -> logical column definitions
//! - `sys.sysrscols` (`m_objId = 3, m_indexId = 0`) -> physical `leaf_offset`, `leaf_null_bit`,
//!   `leaf_bit_position`, and clustered key ordinals
//! - `sys.sysseobjvalues` (`m_objId = 9, m_indexId = 1`) -> values of columns that were added with
//!   a default without rewriting the existing rows
//!
//! Rows on freed pages, or on pages copied again later in the stream, are ignored.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use unbak_core::{
    BudgetPermit, ByteBudget, Catalog, ColumnMeta, Error as CoreError, Sensitive, TableId,
    TableMeta,
};
use unbak_types::{LogicalType, MssqlTypeMapper, NativeType, TypeMapper};

use crate::error::{BakError, BakResult};
use crate::le::{read_i16_le, read_i32_le, read_i64_le, read_u16_le, read_u32_le, read_u64_le};
#[cfg(any(test, feature = "test-support"))]
use crate::page::is_zeroed_page;
use crate::page::{PAGE_SIZE, Page, PageLsn, PageType};
use crate::record::parse_record;
use crate::selective::{AllocationIndex, PageId};
use crate::values::decode_utf16le_into;

/// Fixed allocation-unit `(m_objId, m_indexId)` keys for SQL Server internal system base tables.
const SYS_RSCOLS_AU: (i32, u16) = (3, 0);
const SYS_ROWSETS_AU: (i32, u16) = (5, 0);
const SYS_ALLOCUNITS_AU: (i32, u16) = (7, 0);
const SYS_SEOBJVALUES_AU: (i32, u16) = (9, 1);
const SYS_OWNERS_AU: (i32, u16) = (27, 1);
const SYS_SCHOBJS_AU: (i32, u16) = (34, 1);
const SYS_COLPARS_AU: (i32, u16) = (41, 1);

/// `sys.sysschobjs.status` bit 0 marks Microsoft-shipped internal objects (`is_ms_shipped`).
const STATUS_IS_MS_SHIPPED: i32 = 0x01;

/// Schema id `4` is SQL Server's built-in `sys` schema.
const SYS_SCHEMA_ID: i32 = 4;

/// Allocation unit type `1` is `IN_ROW_DATA`.
const ALLOC_TYPE_IN_ROW_DATA: u8 = 1;

/// Allocation unit type `2` is `LOB_DATA`.
const ALLOC_TYPE_LOB_DATA: u8 = 2;

/// Allocation unit type `3` is `ROW_OVERFLOW_DATA`.
const ALLOC_TYPE_ROW_OVERFLOW_DATA: u8 = 3;

/// `sys.sysseobjvalues.valclass` of a default for rows written before the column was added.
const VALCLASS_ADDED_COLUMN_DEFAULT: u8 = 1;

/// Boot page `(file_id = 1, page_id = 9)` offset of `dbi_dbname` relative to slot 0 (`128` UTF-16LE chars).
const BOOT_DBNAME_OFFSET: usize = 52;
const BOOT_DBNAME_MAX_BYTES: usize = 256;

/// Boot page `(file_id = 1, page_id = 9)` offset of `dbi_checkptLSN` relative to slot 0 (10-byte LSN).
const BOOT_CHECKPT_LSN_OFFSET: usize = 348;

/// Physical storage descriptor for a single table column inside a SQL Server leaf data record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhysicalColumn {
    /// Column name.
    pub name: String,
    /// 1-based SQL Server `column_id`.
    pub column_id: i32,
    /// SQL Server `system_type_id` (`xtype`).
    pub system_type_id: u8,
    /// Canonical lowercase SQL Server type name (for example `"int"`, `"nvarchar"`, `"datetime2"`).
    pub sql_type: String,
    /// Canonical [`LogicalType`] produced by [`MssqlTypeMapper`].
    pub logical_type: LogicalType,
    /// Whether the column allows `NULL`.
    pub nullable: bool,
    /// Declared max byte length (`syscolpars.length`).
    pub max_length: i16,
    /// Declared precision (`syscolpars.prec`).
    pub precision: u8,
    /// Declared scale (`syscolpars.scale`).
    pub scale: u8,
    /// Physical leaf offset (`>= 0` for fixed-length columns; negative `-1, -2, ...` for
    /// variable-length columns where `var_index = (-leaf_offset) - 1`).
    pub leaf_offset: i16,
    /// 1-based bit index into the record's NULL bitmap.
    pub leaf_null_bit: u16,
    /// Bit position (`0..=7`) inside the byte at `leaf_offset` for `bit` columns.
    pub leaf_bit_position: u8,
    /// Zero-based column ordinal inside SQL Server `ROW`-compressed (`CD`) records.
    pub cd_ordinal: usize,
    /// Value of this column in rows written before the column was added.
    pub added_default: AddedColumnDefault,
}

/// Value that rows written before an `ALTER TABLE ... ADD` report for the added column.
#[derive(Debug, Clone, Default)]
pub enum AddedColumnDefault {
    /// The backup records no default: older rows are `NULL`.
    #[default]
    NotRecorded,
    /// Default in the column's own uncompressed record encoding.
    Value(Arc<Sensitive<Vec<u8>>>),
    /// A default is recorded in an encoding this connector cannot decode.
    Unsupported,
}

impl PartialEq for AddedColumnDefault {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::NotRecorded, Self::NotRecorded) | (Self::Unsupported, Self::Unsupported) => true,
            (Self::Value(a), Self::Value(b)) => a.expose_secret() == b.expose_secret(),
            _ => false,
        }
    }
}

impl Eq for AddedColumnDefault {}

/// Complete physical storage layout of a discovered user table needed to route data pages and
/// decode projected columns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TablePhysicalLayout {
    /// Schema-qualified table identifier.
    pub table_id: TableId,
    /// SQL Server `object_id`.
    pub object_id: i32,
    /// Primary `IN_ROW_DATA` allocation unit IDs for this table's heap or clustered index.
    pub allocation_unit_ids: Vec<u64>,
    /// Secondary `LOB_DATA` (`type = 2`) and `ROW_OVERFLOW_DATA` (`type = 3`) allocation unit IDs.
    pub lob_allocation_unit_ids: Vec<u64>,
    /// Columns in source ordinal (`column_id`) order.
    pub columns: Vec<PhysicalColumn>,
    /// Whether any partition of the table uses `ROW`, `PAGE` or columnstore compression.
    pub data_compressed: bool,
}

impl TablePhysicalLayout {
    /// Build a dense boolean mask indexed by `cd_ordinal` indicating which columns are SQL Server
    /// `bit` columns (`system_type_id == 104`), as required by the `ROW` compression CD parser.
    #[must_use]
    pub fn cd_bit_column_mask(&self) -> Vec<bool> {
        let len = self
            .columns
            .iter()
            .map(|c| c.cd_ordinal.saturating_add(1))
            .max()
            .unwrap_or(0);
        let mut mask = vec![false; len];
        for col in &self.columns {
            if col.system_type_id == 104
                && let Some(slot) = mask.get_mut(col.cd_ordinal)
            {
                *slot = true;
            }
        }
        mask
    }
}

/// Why a source column was left out of the discovered catalog.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum SkippedColumnReason {
    /// The SQL Server type cannot be decoded by this connector.
    UnsupportedType,
    /// The column is computed and not persisted, so the backup holds no stored value for it.
    NonPersistedComputed,
}

impl SkippedColumnReason {
    /// Stable value-free label for logs.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnsupportedType => "unsupported_type",
            Self::NonPersistedComputed => "non_persisted_computed",
        }
    }
}

/// Source column omitted from [`DiscoveredBackup::catalog`] because it cannot be decoded.
///
/// Omitted columns have no [`PhysicalColumn`], so they can never be projected, decoded, or
/// emitted (ADR 0006).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedColumn {
    /// Table that declares the column.
    pub table_id: TableId,
    /// Column name.
    pub name: String,
    /// Canonical lowercase SQL Server type name (`"unknown"` if unrecognized).
    pub sql_type: &'static str,
    /// Why the column was omitted.
    pub reason: SkippedColumnReason,
}

/// Result of automatic catalog discovery from a SQL Server `.bak` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredBackup {
    /// Canonical [`unbak_core::Catalog`] exposed by [`unbak_core::Source::discover`].
    pub catalog: Catalog,
    /// Physical storage layouts keyed by [`TableId`] for page routing and record decoding.
    pub layouts: BTreeMap<TableId, TablePhysicalLayout>,
    /// Checkpoint LSN extracted from the database boot page `(1:9)` (`dbi_checkptLSN`), if present.
    pub checkpoint_lsn: Option<PageLsn>,
    /// Columns omitted from `catalog` and `layouts`, in table then ordinal order.
    pub skipped_columns: Vec<SkippedColumn>,
}

/// Copy of a system base table page that catalog rows were read from.
struct CatalogPage {
    allocation_unit_id: u64,
    page_id: PageId,
    mtf_offset: u64,
}

/// System base table row and the index of its page in [`CatalogAccumulator::pages`].
///
/// Whether a page is live is only known once the whole backup was scanned, so rows are kept with
/// their origin and filtered in [`CatalogAccumulator::finish`].
struct FromPage<T> {
    page: usize,
    row: T,
}

struct SysOwnerRow {
    id: i32,
    name: String,
}

struct SysObjectRow {
    object_id: i32,
    schema_id: i32,
    name: String,
}

struct SysRowsetRow {
    hobt_id: u64,
    object_id: i32,
    index_id: i32,
    row_count: i64,
    data_compressed: bool,
}

struct SysAllocUnitRow {
    auid: u64,
    alloc_type: u8,
    owner_hobt_id: u64,
    data_pages: i64,
}

struct SysColParRow {
    object_id: i32,
    col_id: i32,
    name: String,
    xtype: u8,
    max_length: i16,
    precision: u8,
    scale: u8,
    nullable: bool,
    computed: bool,
}

#[derive(Clone, Copy)]
struct SysRsColRow {
    rowset_id: u64,
    /// Table column id (`rscolid`), which matches `syscolpars.colid`.
    column_id: i32,
    /// Storage column id (`hbcolid`).
    storage_column_id: i32,
    ordkey: u16,
    leaf_offset: i16,
    leaf_null_bit: u16,
    leaf_bit_position: u8,
}

struct SysSeObjValueRow {
    rowset_id: u64,
    /// Storage column id (`hbcolid`), which differs from the table column id after some
    /// `ALTER TABLE` changes.
    storage_column_id: i32,
    /// `sql_variant` bytes, or `None` if they are stored off-row.
    variant: Option<Sensitive<Vec<u8>>>,
}

const CATALOG_HEADROOM_BYTES_PER_PAGE: usize = 64;
const CATALOG_HEADROOM_CAP_BYTES: usize = 32 * 1024;

#[derive(Default)]
struct CatalogBudget {
    budget: Option<Arc<ByteBudget>>,
    tracked_bytes: usize,
    permit: Option<BudgetPermit>,
}

impl CatalogBudget {
    fn with_budget(budget: Arc<ByteBudget>) -> Self {
        Self {
            budget: Some(budget),
            tracked_bytes: 0,
            permit: None,
        }
    }

    fn permit_bytes(&self) -> usize {
        self.permit.as_ref().map_or(0, BudgetPermit::bytes)
    }

    fn headroom_bytes(&self) -> usize {
        self.permit_bytes().saturating_sub(self.tracked_bytes)
    }

    fn additional_budget_bytes_for_pages(&self, additional_pages: usize) -> usize {
        if self.budget.is_none() || additional_pages == 0 {
            return 0;
        }
        let needed = additional_pages
            .saturating_mul(CATALOG_HEADROOM_BYTES_PER_PAGE)
            .min(CATALOG_HEADROOM_CAP_BYTES);
        needed.saturating_sub(self.headroom_bytes())
    }

    fn merge_permit(&mut self, extra: BudgetPermit) -> BakResult<()> {
        if extra.bytes() == 0 {
            return Ok(());
        }
        if let Some(active) = self.permit.as_mut() {
            active.merge(extra).map_err(BakError::Core)?;
        } else {
            self.permit = Some(extra);
        }
        Ok(())
    }

    fn charge_bytes(&mut self, bytes: usize) -> BakResult<()> {
        if bytes == 0 {
            return Ok(());
        }
        let Some(budget) = self.budget.as_deref() else {
            return Ok(());
        };
        let headroom = self.headroom_bytes();
        if bytes <= headroom {
            self.tracked_bytes = self.tracked_bytes.saturating_add(bytes);
            return Ok(());
        }
        let deficit = bytes - headroom;
        let extra = match budget.try_acquire(deficit) {
            Ok(Some(permit)) => permit,
            Ok(None) | Err(CoreError::BudgetExceeded { .. }) => {
                return Err(BakError::Core(CoreError::BudgetExceeded {
                    requested: self.permit_bytes().saturating_add(deficit),
                    capacity: budget.capacity(),
                }));
            }
            Err(err) => return Err(BakError::Core(err)),
        };
        self.merge_permit(extra)?;
        self.tracked_bytes = self.tracked_bytes.saturating_add(bytes);
        Ok(())
    }

    fn reserve_vec<T>(&mut self, vec: &mut Vec<T>) -> BakResult<()> {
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

        let Some(budget) = self.budget.as_deref() else {
            vec.reserve(desired_add);
            return Ok(());
        };

        let headroom = self.headroom_bytes();
        let desired_bytes = desired_add
            .checked_mul(elem_size)
            .ok_or(BakError::Overflow {
                context: "catalog_budget_mul",
            })?;
        if desired_bytes <= headroom {
            self.tracked_bytes = self.tracked_bytes.saturating_add(desired_bytes);
            vec.reserve_exact(desired_add);
            return Ok(());
        }

        let acquire_add = |add: usize| -> BakResult<Option<(usize, Option<BudgetPermit>)>> {
            let delta_bytes = add.checked_mul(elem_size).ok_or(BakError::Overflow {
                context: "catalog_budget_mul",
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

        let (actual_add, delta_bytes, extra_permit) =
            if let Some((bytes, extra)) = acquire_add(desired_add)? {
                (desired_add, bytes, extra)
            } else if let Some((bytes, extra)) = acquire_add(1)? {
                (1, bytes, extra)
            } else {
                let deficit = elem_size.saturating_sub(headroom);
                return Err(BakError::Core(CoreError::BudgetExceeded {
                    requested: self.permit_bytes().saturating_add(deficit),
                    capacity: budget.capacity(),
                }));
            };

        if let Some(extra) = extra_permit {
            self.merge_permit(extra)?;
        }
        self.tracked_bytes = self.tracked_bytes.saturating_add(delta_bytes);
        vec.reserve_exact(actual_add);
        Ok(())
    }
}

/// Streaming accumulator for automatic SQL Server system catalog discovery fed one parsed
/// 8 KiB [`Page`] at a time without retaining raw page buffers in memory.
#[derive(Default)]
pub struct CatalogAccumulator {
    database_name: Option<String>,
    checkpoint_lsn: Option<PageLsn>,
    pages: Vec<CatalogPage>,
    owners: Vec<FromPage<SysOwnerRow>>,
    objects: Vec<FromPage<SysObjectRow>>,
    rowsets: Vec<FromPage<SysRowsetRow>>,
    alloc_units: Vec<FromPage<SysAllocUnitRow>>,
    colpars: Vec<FromPage<SysColParRow>>,
    rscols: Vec<FromPage<SysRsColRow>>,
    added_defaults: Vec<FromPage<SysSeObjValueRow>>,
    scratch: String,
    // Declared last so all owned collections drop before releasing permits to `ByteBudget`.
    budget: CatalogBudget,
}

impl std::fmt::Debug for CatalogAccumulator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CatalogAccumulator")
            .field("database_name", &self.database_name)
            .field("checkpoint_lsn", &self.checkpoint_lsn)
            .field("owners_count", &self.owners.len())
            .field("objects_count", &self.objects.len())
            .field("rowsets_count", &self.rowsets.len())
            .field("alloc_units_count", &self.alloc_units.len())
            .field("budgeted_bytes", &self.budget.tracked_bytes)
            .finish_non_exhaustive()
    }
}

impl CatalogAccumulator {
    /// Construct an empty, unbudgeted [`CatalogAccumulator`].
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Construct an empty [`CatalogAccumulator`] that accounts for its internal collections and
    /// cloned catalog strings/byte vectors against `budget`.
    #[must_use]
    pub fn with_budget(budget: Arc<ByteBudget>) -> Self {
        Self {
            budget: CatalogBudget::with_budget(budget),
            ..Self::default()
        }
    }

    /// Return the total [`ByteBudget`] bytes currently held by this accumulator's permit.
    #[must_use]
    pub(crate) fn permit_bytes(&self) -> usize {
        self.budget.permit_bytes()
    }

    /// Compute additional [`ByteBudget`] headroom bytes to pre-reserve for `additional_pages`
    /// upcoming page observations, avoiding contention on `try_acquire` during concurrent scans.
    #[must_use]
    pub(crate) fn additional_budget_bytes_for_pages(&self, additional_pages: usize) -> usize {
        self.budget
            .additional_budget_bytes_for_pages(additional_pages)
    }

    /// Pre-reserve headroom using a caller-supplied [`BudgetPermit`].
    pub(crate) fn reserve_with_permit(&mut self, permit: BudgetPermit) -> BakResult<()> {
        self.budget.merge_permit(permit)
    }

    /// Return the checkpoint LSN observed on boot page `(1:9)`, if already encountered.
    #[must_use]
    pub const fn checkpoint_lsn(&self) -> Option<PageLsn> {
        self.checkpoint_lsn
    }

    /// Observe a single parsed non-zero 8 KiB SQL Server [`Page`] at logical MTF offset `mtf_offset`.
    ///
    /// # Errors
    /// Returns [`BakError`] if a boot page or system base table page is malformed, or
    /// [`BakError::Core`] with [`CoreError::BudgetExceeded`] if catalog allocations exceed the
    /// configured [`ByteBudget`].
    pub fn observe_page(&mut self, mtf_offset: u64, page: &Page<'_>) -> BakResult<()> {
        let hdr = page.header();

        // Boot page (1:9) carries the database name (`dbi_dbname`) and checkpoint LSN.
        if hdr.page_type == PageType::Boot && hdr.file_id == 1 && hdr.page_id == 9 {
            if let Some(name) = parse_boot_database_name(page, &mut self.scratch)? {
                let prev_len = self.database_name.as_ref().map_or(0, String::len);
                self.budget
                    .charge_bytes(name.len().saturating_sub(prev_len))?;
                self.database_name = Some(name.to_owned());
            }
            if let Some(lsn) = parse_boot_checkpoint_lsn(page)? {
                self.checkpoint_lsn = Some(lsn);
            }
            return Ok(());
        }

        if hdr.page_type != PageType::Data {
            return Ok(());
        }

        let from = self.pages.len();
        match (hdr.obj_id, hdr.index_id) {
            SYS_OWNERS_AU => {
                parse_sysowners_page(
                    page,
                    from,
                    &mut self.owners,
                    &mut self.scratch,
                    &mut self.budget,
                )?;
            }
            SYS_SCHOBJS_AU => {
                parse_sysschobjs_page(
                    page,
                    from,
                    &mut self.objects,
                    &mut self.scratch,
                    &mut self.budget,
                )?;
            }
            SYS_ROWSETS_AU => {
                parse_sysrowsets_page(page, from, &mut self.rowsets, &mut self.budget)?;
            }
            SYS_ALLOCUNITS_AU => {
                parse_sysallocunits_page(page, from, &mut self.alloc_units, &mut self.budget)?;
            }
            SYS_COLPARS_AU => {
                parse_syscolpars_page(
                    page,
                    from,
                    &mut self.colpars,
                    &mut self.scratch,
                    &mut self.budget,
                )?;
            }
            SYS_RSCOLS_AU => {
                parse_sysrscols_page(page, from, &mut self.rscols, &mut self.budget)?;
            }
            SYS_SEOBJVALUES_AU => {
                parse_sysseobjvalues_page(page, from, &mut self.added_defaults, &mut self.budget)?;
            }
            _ => return Ok(()),
        }
        self.budget.reserve_vec(&mut self.pages)?;
        self.pages.push(CatalogPage {
            allocation_unit_id: hdr.allocation_unit_id(),
            page_id: PageId::new(hdr.file_id, hdr.page_id),
            mtf_offset,
        });
        Ok(())
    }

    /// Finalize catalog discovery and build the deterministic [`DiscoveredBackup`] from rows on
    /// pages that `alloc_index` (covering every observed page) reports as live.
    ///
    /// # Errors
    /// Returns [`BakError`] if system catalog metadata is inconsistent. Columns this connector
    /// cannot decode are reported in [`DiscoveredBackup::skipped_columns`] instead of failing.
    #[expect(clippy::too_many_lines)]
    pub fn finish(self, alloc_index: &AllocationIndex) -> BakResult<DiscoveredBackup> {
        let Self {
            budget: _budget,
            database_name,
            checkpoint_lsn,
            pages,
            owners,
            objects,
            rowsets,
            alloc_units,
            colpars,
            rscols,
            added_defaults,
            scratch: _,
        } = self;

        let live_pages: Vec<bool> = pages
            .iter()
            .map(|p| alloc_index.is_live_page(p.allocation_unit_id, p.page_id, p.mtf_offset))
            .collect();
        let owners: HashMap<i32, String> = live_rows(owners, &live_pages)
            .map(|owner| (owner.id, owner.name))
            .collect();
        let objects: Vec<SysObjectRow> = live_rows(objects, &live_pages).collect();
        let rowsets: Vec<SysRowsetRow> = live_rows(rowsets, &live_pages).collect();
        let alloc_units: Vec<SysAllocUnitRow> = live_rows(alloc_units, &live_pages).collect();
        let mut colpars_by_obj: HashMap<i32, Vec<SysColParRow>> = HashMap::new();
        for col in live_rows(colpars, &live_pages) {
            colpars_by_obj.entry(col.object_id).or_default().push(col);
        }
        let mut rscols_by_rowset: HashMap<u64, HashMap<i32, SysRsColRow>> = HashMap::new();
        for rscol in live_rows(rscols, &live_pages) {
            rscols_by_rowset
                .entry(rscol.rowset_id)
                .or_default()
                .insert(rscol.column_id, rscol);
        }

        let added_defaults: HashMap<(u64, i32), Option<Sensitive<Vec<u8>>>> =
            live_rows(added_defaults, &live_pages)
                .map(|d| ((d.rowset_id, d.storage_column_id), d.variant))
                .collect();

        // Index IN_ROW_DATA allocation units by owner hobt_id.
        let mut aunits_by_hobt: HashMap<u64, Vec<&SysAllocUnitRow>> = HashMap::new();
        for au in &alloc_units {
            aunits_by_hobt.entry(au.owner_hobt_id).or_default().push(au);
        }

        // Index base rowsets (index_id 0 = heap, 1 = clustered index) by object_id.
        let mut rowsets_by_obj: HashMap<i32, Vec<&SysRowsetRow>> = HashMap::new();
        for rs in &rowsets {
            if rs.index_id == 0 || rs.index_id == 1 {
                rowsets_by_obj.entry(rs.object_id).or_default().push(rs);
            }
        }
        // Keep `primary_hobt` and added-column default selection independent of page scan order.
        for obj_rowsets in rowsets_by_obj.values_mut() {
            obj_rowsets.sort_by_key(|rs| (rs.index_id, rs.hobt_id));
        }

        let mapper = MssqlTypeMapper;
        let mut table_metas: Vec<TableMeta> = Vec::new();
        let mut layouts: BTreeMap<TableId, TablePhysicalLayout> = BTreeMap::new();
        let mut skipped_columns: Vec<SkippedColumn> = Vec::new();

        for obj in &objects {
            let schema_name = owners
                .get(&obj.schema_id)
                .cloned()
                .unwrap_or_else(|| format!("schema_{}", obj.schema_id));
            let table_id = TableId::new(schema_name, obj.name.clone());

            let Some(obj_rowsets) = rowsets_by_obj.get(&obj.object_id) else {
                continue;
            };

            let mut au_ids = Vec::new();
            let mut lob_au_ids = Vec::new();
            let mut total_rows: u64 = 0;
            let mut total_data_pages: u64 = 0;
            let mut primary_hobt: Option<u64> = None;
            let mut data_compressed = false;

            for rs in obj_rowsets {
                primary_hobt.get_or_insert(rs.hobt_id);
                data_compressed |= rs.data_compressed;
                if let Ok(r) = u64::try_from(rs.row_count) {
                    total_rows = total_rows.saturating_add(r);
                }
                if let Some(aus) = aunits_by_hobt.get(&rs.hobt_id) {
                    for au in aus {
                        if au.alloc_type == ALLOC_TYPE_IN_ROW_DATA {
                            au_ids.push(au.auid);
                            if let Ok(dp) = u64::try_from(au.data_pages) {
                                total_data_pages = total_data_pages.saturating_add(dp);
                            }
                        } else if au.alloc_type == ALLOC_TYPE_LOB_DATA
                            || au.alloc_type == ALLOC_TYPE_ROW_OVERFLOW_DATA
                        {
                            lob_au_ids.push(au.auid);
                        }
                    }
                }
            }
            au_ids.sort_unstable();
            au_ids.dedup();
            lob_au_ids.sort_unstable();
            lob_au_ids.dedup();

            let Some(hobt_id) = primary_hobt else {
                continue;
            };
            let Some(raw_cols) = colpars_by_obj.get(&obj.object_id) else {
                continue;
            };
            let rscol_map = rscols_by_rowset.get(&hobt_id);

            let mut sorted_cols: Vec<&SysColParRow> = raw_cols.iter().collect();
            sorted_cols.sort_by_key(|c| c.col_id);

            let mut physical_cols = Vec::with_capacity(sorted_cols.len());
            let mut meta_cols = Vec::with_capacity(sorted_cols.len());
            let mut pk_entries: Vec<(u16, String)> = Vec::new();
            let mut bit_counts_by_offset: HashMap<i16, u8> = HashMap::new();
            let mut key_has_skipped_column = false;

            for (ordinal_idx, col) in sorted_cols.iter().enumerate() {
                let sql_type = sql_type_name_from_xtype(col.xtype).unwrap_or("unknown");
                let rscol = rscol_map.and_then(|m| m.get(&col.col_id).copied());
                let mut skip = |reason| {
                    skipped_columns.push(SkippedColumn {
                        table_id: table_id.clone(),
                        name: col.name.clone(),
                        sql_type,
                        reason,
                    });
                };

                let Some(rscol) = rscol else {
                    if col.computed {
                        skip(SkippedColumnReason::NonPersistedComputed);
                        continue;
                    }
                    return Err(BakError::Catalog {
                        detail: "missing sysrscols physical column layout entry",
                    });
                };
                if !is_decodable_sql_type(sql_type) {
                    key_has_skipped_column |= rscol.ordkey > 0;
                    skip(SkippedColumnReason::UnsupportedType);
                    continue;
                }
                let native = build_native_type(sql_type, col.max_length, col.precision, col.scale)?;
                let logical_type = mapper
                    .to_logical(&native)
                    .map_err(|e| BakError::Core(e.into()))?;

                let mut bit_pos = rscol.leaf_bit_position;
                if col.xtype == 104 {
                    // Track sequential BIT columns sharing a single fixed-region byte.
                    let counter = bit_counts_by_offset.entry(rscol.leaf_offset).or_insert(0);
                    if bit_pos == 0 && *counter > 0 {
                        bit_pos = *counter;
                    }
                    *counter = counter.saturating_add(1);
                }

                let is_primary_key = rscol.ordkey > 0;
                if is_primary_key {
                    pk_entries.push((rscol.ordkey, col.name.clone()));
                }

                let ordinal = u32::try_from(ordinal_idx).map_err(|_| BakError::Overflow {
                    context: "catalog_column_ordinal",
                })?;

                meta_cols.push(ColumnMeta {
                    name: col.name.clone(),
                    ordinal,
                    native_type: native,
                    logical_type: logical_type.clone(),
                    nullable: col.nullable,
                    is_primary_key,
                });

                let cd_ordinal = if rscol.leaf_null_bit > 0 {
                    usize::from(rscol.leaf_null_bit - 1)
                } else {
                    ordinal_idx
                };

                // Rebuilding one partition drops only that partition's entry.
                let added_default = obj_rowsets
                    .iter()
                    .find_map(|rs| added_defaults.get(&(rs.hobt_id, rscol.storage_column_id)))
                    .map_or(AddedColumnDefault::NotRecorded, |variant| {
                        variant
                            .as_ref()
                            .and_then(|v| default_record_bytes(v.expose_secret(), col, bit_pos))
                            .map_or(AddedColumnDefault::Unsupported, |bytes| {
                                AddedColumnDefault::Value(Arc::new(Sensitive::new(bytes)))
                            })
                    });

                physical_cols.push(PhysicalColumn {
                    name: col.name.clone(),
                    column_id: col.col_id,
                    system_type_id: col.xtype,
                    sql_type: sql_type.to_owned(),
                    logical_type,
                    nullable: col.nullable,
                    max_length: col.max_length,
                    precision: col.precision,
                    scale: col.scale,
                    leaf_offset: rscol.leaf_offset,
                    leaf_null_bit: rscol.leaf_null_bit,
                    leaf_bit_position: bit_pos,
                    cd_ordinal,
                    added_default,
                });
            }

            // A table with no decodable column has nothing to select or emit.
            if meta_cols.is_empty() {
                continue;
            }

            // A partial key would treat distinct rows as duplicates, so report no key instead.
            if key_has_skipped_column {
                pk_entries.clear();
                for col in &mut meta_cols {
                    col.is_primary_key = false;
                }
            }
            pk_entries.sort_by_key(|(ord, _)| *ord);
            let primary_key: Vec<String> = pk_entries.into_iter().map(|(_, name)| name).collect();
            let estimated_bytes = total_data_pages.saturating_mul(PAGE_SIZE as u64);

            table_metas.push(TableMeta {
                id: table_id.clone(),
                columns: meta_cols,
                primary_key,
                foreign_keys: Vec::new(),
                estimated_rows: Some(total_rows),
                estimated_bytes: Some(estimated_bytes),
            });

            layouts.insert(
                table_id.clone(),
                TablePhysicalLayout {
                    table_id,
                    object_id: obj.object_id,
                    allocation_unit_ids: au_ids,
                    lob_allocation_unit_ids: lob_au_ids,
                    columns: physical_cols,
                    data_compressed,
                },
            );
        }

        // Deterministic ordering independent of page scan order.
        table_metas.sort_by(|a, b| a.id.cmp(&b.id));
        skipped_columns.sort_by(|a, b| a.table_id.cmp(&b.table_id));

        let catalog = Catalog {
            source_kind: "mssql-bak".to_owned(),
            database_name,
            snapshot_id: checkpoint_lsn.map(|lsn| lsn.to_string()),
            tables: table_metas,
        };

        Ok(DiscoveredBackup {
            catalog,
            layouts,
            checkpoint_lsn,
            skipped_columns,
        })
    }
}

/// Discover database metadata, user tables, column types, and physical storage layouts directly
/// from the 8 KiB SQL Server pages extracted out of a `.bak` MTF stream.
///
/// # Errors
/// Returns [`BakError`] if system catalog pages are corrupt.
#[cfg(any(test, feature = "test-support"))]
pub fn discover_catalog(pages: &[&[u8]]) -> BakResult<DiscoveredBackup> {
    let mut acc = CatalogAccumulator::new();
    let mut alloc_index = crate::selective::AllocationIndexBuilder::new();
    for (&raw_page, mtf_offset) in pages.iter().zip((0u64..).step_by(PAGE_SIZE)) {
        if raw_page.len() != PAGE_SIZE || is_zeroed_page(raw_page) {
            continue;
        }
        let page = Page::parse(raw_page)?;
        acc.observe_page(mtf_offset, &page)?;
        alloc_index.observe_page(mtf_offset, &page)?;
    }
    acc.finish(&alloc_index.finish(None))
}

/// Drop rows read from pages that are not live.
fn live_rows<T>(rows: Vec<FromPage<T>>, live_pages: &[bool]) -> impl Iterator<Item = T> {
    rows.into_iter()
        .filter(|r| live_pages.get(r.page).copied().unwrap_or(false))
        .map(|r| r.row)
}

/// Extract `dbi_checkptLSN` (10-byte LSN at slot 0 offset `348`) from SQL Server boot page `(1:9)`.
fn parse_boot_checkpoint_lsn(page: &Page<'_>) -> BakResult<Option<PageLsn>> {
    if page.header().slot_count == 0 {
        return Ok(None);
    }
    let Some(slot0) = page.record_slice(0)? else {
        return Ok(None);
    };
    let end = BOOT_CHECKPT_LSN_OFFSET
        .checked_add(10)
        .ok_or(BakError::Overflow {
            context: "boot_checkpt_lsn_end",
        })?;
    let Some(raw) = slot0.get(BOOT_CHECKPT_LSN_OFFSET..end) else {
        return Ok(None);
    };
    let (Some(vlf_seq), Some(block_offset), Some(slot_number)) = (
        read_u32_le(raw, 0),
        read_u32_le(raw, 4),
        read_u16_le(raw, 8),
    ) else {
        return Ok(None);
    };
    let lsn = PageLsn {
        vlf_seq,
        block_offset,
        slot_number,
    };
    if lsn.is_zero() {
        Ok(None)
    } else {
        Ok(Some(lsn))
    }
}

fn parse_boot_database_name<'a>(
    page: &Page<'_>,
    scratch: &'a mut String,
) -> BakResult<Option<&'a str>> {
    if page.header().slot_count == 0 {
        return Ok(None);
    }
    let Some(slot0) = page.record_slice(0)? else {
        return Ok(None);
    };
    let end = BOOT_DBNAME_OFFSET
        .checked_add(BOOT_DBNAME_MAX_BYTES)
        .ok_or(BakError::Overflow {
            context: "boot_dbname_end",
        })?;
    let Some(raw) = slot0.get(BOOT_DBNAME_OFFSET..end) else {
        return Ok(None);
    };
    let decoded = decode_utf16le_into(raw, scratch, "dbi_dbname", "nchar")?;
    // SQL Server initializes the 256-byte `dbi_dbname` slot with `0x20` bytes, which decode as
    // `U+2020` (`0x2020`) in UTF-16LE after the UTF-16LE database name.
    let trimmed = decoded.trim_end_matches(['\u{2020}', '\0', ' ']);
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed))
    }
}

fn parse_sysowners_page(
    page: &Page<'_>,
    from: usize,
    owners: &mut Vec<FromPage<SysOwnerRow>>,
    scratch: &mut String,
    budget: &mut CatalogBudget,
) -> BakResult<()> {
    let hdr = page.header();
    for slot in 0..hdr.slot_count {
        let Some(raw) = page.record_slice(slot)? else {
            continue;
        };
        let rec = parse_record(raw, hdr.file_id, hdr.page_id, slot)?;
        if !rec.record_type().is_live_data() || rec.fixed_len() < 8 {
            continue;
        }
        let id = read_i32_le(rec.fixed_slice(4, 4)?, 0).ok_or(BakError::InvalidRecord {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            slot,
            detail: "fixed column slice out of record bounds",
        })?;
        let name_var = rec.var_slice(0)?;
        if !name_var.is_complex && !name_var.bytes.is_empty() {
            let name = decode_utf16le_into(name_var.bytes, scratch, "sysowners.name", "nvarchar")?;
            budget.reserve_vec(owners)?;
            budget.charge_bytes(name.len())?;
            owners.push(FromPage {
                page: from,
                row: SysOwnerRow {
                    id,
                    name: name.to_owned(),
                },
            });
        }
    }
    Ok(())
}

fn parse_sysschobjs_page(
    page: &Page<'_>,
    from: usize,
    objects: &mut Vec<FromPage<SysObjectRow>>,
    scratch: &mut String,
    budget: &mut CatalogBudget,
) -> BakResult<()> {
    let hdr = page.header();
    for slot in 0..hdr.slot_count {
        let Some(raw) = page.record_slice(slot)? else {
            continue;
        };
        let rec = parse_record(raw, hdr.file_id, hdr.page_id, slot)?;
        if !rec.record_type().is_live_data() || rec.fixed_len() < 19 {
            continue;
        }
        let obj_type = rec.fixed_slice(17, 2)?;
        if obj_type != b"U " {
            continue;
        }
        let nsclass = rec.fixed_slice(12, 1)?[0];
        if nsclass != 0 {
            continue;
        }
        let fixed_err = || BakError::InvalidRecord {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            slot,
            detail: "fixed column slice out of record bounds",
        };
        let status = read_i32_le(rec.fixed_slice(13, 4)?, 0).ok_or_else(fixed_err)?;
        if (status & STATUS_IS_MS_SHIPPED) != 0 {
            continue;
        }
        let schema_id = read_i32_le(rec.fixed_slice(8, 4)?, 0).ok_or_else(fixed_err)?;
        if schema_id == SYS_SCHEMA_ID {
            continue;
        }
        let object_id = read_i32_le(rec.fixed_slice(4, 4)?, 0).ok_or_else(fixed_err)?;
        let name_var = rec.var_slice(0)?;
        if name_var.is_complex || name_var.bytes.is_empty() {
            continue;
        }
        let name = decode_utf16le_into(name_var.bytes, scratch, "sysschobjs.name", "nvarchar")?;
        budget.reserve_vec(objects)?;
        budget.charge_bytes(name.len())?;
        objects.push(FromPage {
            page: from,
            row: SysObjectRow {
                object_id,
                schema_id,
                name: name.to_owned(),
            },
        });
    }
    Ok(())
}

fn parse_sysseobjvalues_page(
    page: &Page<'_>,
    from: usize,
    added_defaults: &mut Vec<FromPage<SysSeObjValueRow>>,
    budget: &mut CatalogBudget,
) -> BakResult<()> {
    let hdr = page.header();
    for slot in 0..hdr.slot_count {
        let Some(raw) = page.record_slice(slot)? else {
            continue;
        };
        let rec = parse_record(raw, hdr.file_id, hdr.page_id, slot)?;
        if !rec.record_type().is_live_data() || rec.fixed_len() < 25 {
            continue;
        }
        let fixed_err = || BakError::InvalidRecord {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            slot,
            detail: "fixed column slice out of record bounds",
        };
        let value_class = rec.fixed_slice(4, 1)?[0];
        let value_num = read_i32_le(rec.fixed_slice(21, 4)?, 0).ok_or_else(fixed_err)?;
        if value_class != VALCLASS_ADDED_COLUMN_DEFAULT || value_num != 0 {
            continue;
        }
        let rowset_id = read_u64_le(rec.fixed_slice(5, 8)?, 0).ok_or_else(fixed_err)?;
        let sub_id = read_u64_le(rec.fixed_slice(13, 8)?, 0).ok_or_else(fixed_err)?;
        let Ok(storage_column_id) = i32::try_from(sub_id) else {
            continue;
        };
        let value = rec.var_slice(0)?;
        let variant_bytes = if value.is_complex {
            0
        } else {
            value.bytes.len()
        };
        budget.reserve_vec(added_defaults)?;
        budget.charge_bytes(variant_bytes)?;
        added_defaults.push(FromPage {
            page: from,
            row: SysSeObjValueRow {
                rowset_id,
                storage_column_id,
                variant: (!value.is_complex).then(|| Sensitive::new(value.bytes.to_vec())),
            },
        });
    }
    Ok(())
}

/// Convert a `sql_variant` default (`base type, version, type properties, value`) to the bytes an
/// uncompressed record would hold for `col`, or `None` if the encoding is not recognized.
fn default_record_bytes(variant: &[u8], col: &SysColParRow, bit_position: u8) -> Option<Vec<u8>> {
    let (&[base_type, version], rest) = variant.split_first_chunk::<2>()?;
    if base_type != col.xtype || version != 1 {
        return None;
    }
    let fixed_len = usize::try_from(col.max_length).ok();
    match sql_type_name_from_xtype(base_type)? {
        // A record packs up to 8 `bit` columns in one byte.
        "bit" => match *rest {
            [value] => Some(vec![
                u8::from(value != 0).checked_shl(u32::from(bit_position))?,
            ]),
            _ => None,
        },
        "tinyint" | "smallint" | "int" | "bigint" | "real" | "float" | "money" | "smallmoney"
        | "date" | "datetime" | "smalldatetime" | "uniqueidentifier" => {
            (Some(rest.len()) == fixed_len).then(|| rest.to_vec())
        }
        "decimal" | "numeric" => {
            let (&[precision, scale], value) = rest.split_first_chunk::<2>()?;
            (precision <= col.precision && scale == col.scale).then(|| value.to_vec())
        }
        "time" | "datetime2" => {
            let (&[scale], value) = rest.split_first_chunk::<1>()?;
            (scale == col.scale && Some(value.len()) == fixed_len).then(|| value.to_vec())
        }
        // Maximum length (2 bytes) and collation (4 bytes) come before the text.
        "char" | "varchar" | "nchar" | "nvarchar" => Some(rest.get(6..)?.to_vec()),
        _ => None,
    }
}

fn parse_sysrowsets_page(
    page: &Page<'_>,
    from: usize,
    rowsets: &mut Vec<FromPage<SysRowsetRow>>,
    budget: &mut CatalogBudget,
) -> BakResult<()> {
    let hdr = page.header();
    for slot in 0..hdr.slot_count {
        let Some(raw) = page.record_slice(slot)? else {
            continue;
        };
        let rec = parse_record(raw, hdr.file_id, hdr.page_id, slot)?;
        if !rec.record_type().is_live_data() || rec.fixed_len() < 39 {
            continue;
        }
        let fixed_err = || BakError::InvalidRecord {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            slot,
            detail: "fixed column slice out of record bounds",
        };
        let hobt_id = read_u64_le(rec.fixed_slice(4, 8)?, 0).ok_or_else(fixed_err)?;
        let object_id = read_i32_le(rec.fixed_slice(13, 4)?, 0).ok_or_else(fixed_err)?;
        let index_id = read_i32_le(rec.fixed_slice(17, 4)?, 0).ok_or_else(fixed_err)?;
        let row_count = read_i64_le(rec.fixed_slice(31, 8)?, 0).ok_or_else(fixed_err)?;
        // `cmprlevel`: 0 = none, 1 = row, 2 = page, 3 and above = columnstore.
        let data_compressed = rec.fixed_len() > 39 && rec.fixed_slice(39, 1)?[0] != 0;
        budget.reserve_vec(rowsets)?;
        rowsets.push(FromPage {
            page: from,
            row: SysRowsetRow {
                hobt_id,
                object_id,
                index_id,
                row_count,
                data_compressed,
            },
        });
    }
    Ok(())
}

fn parse_sysallocunits_page(
    page: &Page<'_>,
    from: usize,
    alloc_units: &mut Vec<FromPage<SysAllocUnitRow>>,
    budget: &mut CatalogBudget,
) -> BakResult<()> {
    let hdr = page.header();
    for slot in 0..hdr.slot_count {
        let Some(raw) = page.record_slice(slot)? else {
            continue;
        };
        let rec = parse_record(raw, hdr.file_id, hdr.page_id, slot)?;
        if !rec.record_type().is_live_data() || rec.fixed_len() < 61 {
            continue;
        }
        let alloc_type = rec.fixed_slice(12, 1)?[0];
        if alloc_type != ALLOC_TYPE_IN_ROW_DATA
            && alloc_type != ALLOC_TYPE_LOB_DATA
            && alloc_type != ALLOC_TYPE_ROW_OVERFLOW_DATA
        {
            continue;
        }
        let fixed_err = || BakError::InvalidRecord {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            slot,
            detail: "fixed column slice out of record bounds",
        };
        let auid = read_u64_le(rec.fixed_slice(4, 8)?, 0).ok_or_else(fixed_err)?;
        let owner_hobt_id = read_u64_le(rec.fixed_slice(13, 8)?, 0).ok_or_else(fixed_err)?;
        let data_pages = read_i64_le(rec.fixed_slice(53, 8)?, 0).ok_or_else(fixed_err)?;
        budget.reserve_vec(alloc_units)?;
        alloc_units.push(FromPage {
            page: from,
            row: SysAllocUnitRow {
                auid,
                alloc_type,
                owner_hobt_id,
                data_pages,
            },
        });
    }
    Ok(())
}

fn parse_syscolpars_page(
    page: &Page<'_>,
    from: usize,
    colpars: &mut Vec<FromPage<SysColParRow>>,
    scratch: &mut String,
    budget: &mut CatalogBudget,
) -> BakResult<()> {
    let hdr = page.header();
    for slot in 0..hdr.slot_count {
        let Some(raw) = page.record_slice(slot)? else {
            continue;
        };
        let rec = parse_record(raw, hdr.file_id, hdr.page_id, slot)?;
        if !rec.record_type().is_live_data() || rec.fixed_len() < 31 {
            continue;
        }
        let fixed_err = || BakError::InvalidRecord {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            slot,
            detail: "fixed column slice out of record bounds",
        };
        let number = read_i16_le(rec.fixed_slice(8, 2)?, 0).ok_or_else(fixed_err)?;
        // `number == 0` identifies table columns (non-zero is procedure parameters).
        if number != 0 {
            continue;
        }
        let object_id = read_i32_le(rec.fixed_slice(4, 4)?, 0).ok_or_else(fixed_err)?;
        let col_id = read_i32_le(rec.fixed_slice(10, 4)?, 0).ok_or_else(fixed_err)?;
        let xtype = rec.fixed_slice(14, 1)?[0];
        let max_length = read_i16_le(rec.fixed_slice(19, 2)?, 0).ok_or_else(fixed_err)?;
        let precision = rec.fixed_slice(21, 1)?[0];
        let scale = rec.fixed_slice(22, 1)?[0];
        let status = read_u32_le(rec.fixed_slice(27, 4)?, 0).ok_or_else(fixed_err)?;
        // Bit 0 (`0x01`) of `syscolpars.status` is NOT NULL.
        let nullable = (status & 0x01) == 0;
        // Bit 4 (`0x10`) marks a computed column; only persisted ones have a stored value.
        let computed = (status & 0x10) != 0;

        let name_var = rec.var_slice(0)?;
        if name_var.is_complex || name_var.bytes.is_empty() {
            continue;
        }
        let name = decode_utf16le_into(name_var.bytes, scratch, "syscolpars.name", "nvarchar")?;
        budget.reserve_vec(colpars)?;
        budget.charge_bytes(name.len())?;
        colpars.push(FromPage {
            page: from,
            row: SysColParRow {
                object_id,
                col_id,
                name: name.to_owned(),
                xtype,
                max_length,
                precision,
                scale,
                nullable,
                computed,
            },
        });
    }
    Ok(())
}

fn parse_sysrscols_page(
    page: &Page<'_>,
    from: usize,
    rscols: &mut Vec<FromPage<SysRsColRow>>,
    budget: &mut CatalogBudget,
) -> BakResult<()> {
    let hdr = page.header();
    for slot in 0..hdr.slot_count {
        let Some(raw) = page.record_slice(slot)? else {
            continue;
        };
        let rec = parse_record(raw, hdr.file_id, hdr.page_id, slot)?;
        if !rec.record_type().is_live_data() || rec.fixed_len() < 54 {
            continue;
        }
        let fixed_err = || BakError::InvalidRecord {
            file_id: hdr.file_id,
            page_id: hdr.page_id,
            slot,
            detail: "fixed column slice out of record bounds",
        };
        let rowset_id = read_u64_le(rec.fixed_slice(4, 8)?, 0).ok_or_else(fixed_err)?;
        // `rscolid`, not `hbcolid` (`+16`): the latter is a storage id that no longer matches the
        // table column id once columns or the clustered key changed.
        let column_id = read_i32_le(rec.fixed_slice(12, 4)?, 0).ok_or_else(fixed_err)?;
        let storage_column_id = read_i32_le(rec.fixed_slice(16, 4)?, 0).ok_or_else(fixed_err)?;
        let ordkey = read_u16_le(rec.fixed_slice(36, 2)?, 0).ok_or_else(fixed_err)?;
        let leaf_offset = read_i16_le(rec.fixed_slice(44, 2)?, 0).ok_or_else(fixed_err)?;
        let leaf_null_bit = read_u16_le(rec.fixed_slice(48, 2)?, 0).ok_or_else(fixed_err)?;
        let leaf_bit_position =
            u8::try_from(read_u16_le(rec.fixed_slice(52, 2)?, 0).ok_or_else(fixed_err)?)
                .unwrap_or(0);

        budget.reserve_vec(rscols)?;
        rscols.push(FromPage {
            page: from,
            row: SysRsColRow {
                rowset_id,
                column_id,
                storage_column_id,
                ordkey,
                leaf_offset,
                leaf_null_bit,
                leaf_bit_position,
            },
        });
    }
    Ok(())
}

/// Map SQL Server `system_type_id` (`xtype`) to its canonical lowercase type name.
#[must_use]
pub fn sql_type_name_from_xtype(xtype: u8) -> Option<&'static str> {
    match xtype {
        36 => Some("uniqueidentifier"),
        40 => Some("date"),
        41 => Some("time"),
        42 => Some("datetime2"),
        43 => Some("datetimeoffset"),
        48 => Some("tinyint"),
        52 => Some("smallint"),
        56 => Some("int"),
        58 => Some("smalldatetime"),
        59 => Some("real"),
        60 => Some("money"),
        61 => Some("datetime"),
        62 => Some("float"),
        104 => Some("bit"),
        106 => Some("decimal"),
        108 => Some("numeric"),
        122 => Some("smallmoney"),
        127 => Some("bigint"),
        165 => Some("varbinary"),
        167 => Some("varchar"),
        173 => Some("binary"),
        175 => Some("char"),
        231 => Some("nvarchar"),
        239 => Some("nchar"),
        241 => Some("xml"),
        34 => Some("image"),
        35 => Some("text"),
        99 => Some("ntext"),
        98 => Some("sql_variant"),
        189 => Some("timestamp"),
        240 => Some("clr_udt"),
        _ => None,
    }
}

/// Whether stored values of `sql_type` can be decoded into Arrow by this connector.
///
/// `xml` is excluded because SQL Server stores it as binary XML, not text.
fn is_decodable_sql_type(sql_type: &str) -> bool {
    !matches!(
        sql_type,
        "unknown"
            | "xml"
            | "text"
            | "ntext"
            | "image"
            | "datetimeoffset"
            | "sql_variant"
            | "timestamp"
            | "clr_udt"
    )
}

fn build_native_type(
    sql_type: &str,
    max_length: i16,
    precision: u8,
    scale: u8,
) -> BakResult<NativeType> {
    let mut native = NativeType::new(sql_type);
    match sql_type {
        "decimal" | "numeric" => {
            let scale_i8 = i8::try_from(scale).map_err(|_| BakError::Catalog {
                detail: "decimal scale overflows i8",
            })?;
            native = native.with_precision_scale(precision, scale_i8);
        }
        "time" | "datetime2" => {
            let scale_i8 = i8::try_from(scale).map_err(|_| BakError::Catalog {
                detail: "temporal scale overflows i8",
            })?;
            native = native.with_scale(scale_i8);
        }
        "char" | "varchar" | "nchar" | "nvarchar" | "binary" | "varbinary" => {
            native = native.with_max_length(i32::from(max_length));
        }
        _ => {}
    }
    Ok(native)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_all_24_p0_xtypes_through_mssql_type_mapper() {
        let mapper = MssqlTypeMapper;
        let samples: &[(u8, i16, u8, u8)] = &[
            (104, 1, 1, 0),   // bit
            (48, 1, 3, 0),    // tinyint
            (52, 2, 5, 0),    // smallint
            (56, 4, 10, 0),   // int
            (127, 8, 19, 0),  // bigint
            (59, 4, 24, 0),   // real
            (62, 8, 53, 0),   // float
            (106, 9, 18, 4),  // decimal
            (108, 9, 10, 2),  // numeric
            (60, 8, 19, 4),   // money
            (122, 4, 10, 4),  // smallmoney
            (175, 10, 0, 0),  // char
            (167, 100, 0, 0), // varchar
            (239, 16, 0, 0),  // nchar
            (231, 200, 0, 0), // nvarchar
            (173, 16, 0, 0),  // binary
            (165, 64, 0, 0),  // varbinary
            (36, 16, 0, 0),   // uniqueidentifier
            (40, 3, 10, 0),   // date
            (41, 5, 16, 7),   // time(7)
            (61, 8, 23, 3),   // datetime
            (58, 4, 16, 0),   // smalldatetime
            (42, 8, 26, 6),   // datetime2(6)
        ];
        for &(xtype, len, prec, scale) in samples {
            let name = sql_type_name_from_xtype(xtype).expect("known xtype");
            let native = build_native_type(name, len, prec, scale).expect("native");
            assert!(
                mapper.to_logical(&native).is_ok(),
                "failed mapping xtype={xtype} ({name})"
            );
        }
    }

    fn craft_varlen_record(fixed: &[u8], var0: &[u8]) -> Vec<u8> {
        let fixed_len = 4 + fixed.len();
        let mut rec = Vec::with_capacity(fixed_len + 2 + 1 + 2 + 2 + var0.len());
        rec.push(0x30); // primary record with null bitmap + varlen columns
        rec.push(0x00);
        rec.extend_from_slice(&u16::try_from(fixed_len).expect("u16").to_le_bytes());
        rec.extend_from_slice(fixed);
        // Column count = 2, 1-byte null bitmap (all non-null)
        rec.extend_from_slice(&2u16.to_le_bytes());
        rec.push(0x00);
        // Variable column count = 1, 1 offset entry pointing to end of var0
        rec.extend_from_slice(&1u16.to_le_bytes());
        let var_end = rec.len() + 2 + var0.len();
        rec.extend_from_slice(&u16::try_from(var_end).expect("u16").to_le_bytes());
        rec.extend_from_slice(var0);
        rec
    }

    fn craft_catalog_data_page(
        page_id: i32,
        obj_id: i32,
        index_id: u16,
        records: &[Vec<u8>],
    ) -> [u8; PAGE_SIZE] {
        let mut raw = [0u8; PAGE_SIZE];
        raw[0] = 1; // header_version
        raw[1] = 1; // PageType::Data
        raw[6..8].copy_from_slice(&index_id.to_le_bytes());
        raw[22..24].copy_from_slice(&u16::try_from(records.len()).expect("u16").to_le_bytes());
        raw[24..28].copy_from_slice(&obj_id.to_le_bytes());
        raw[32..36].copy_from_slice(&page_id.to_le_bytes());
        raw[36..38].copy_from_slice(&1i16.to_le_bytes()); // file_id = 1

        let mut cursor = 96usize;
        for (slot, rec) in records.iter().enumerate() {
            raw[cursor..cursor + rec.len()].copy_from_slice(rec);
            let slot_pos = PAGE_SIZE - (slot + 1) * 2;
            raw[slot_pos..slot_pos + 2]
                .copy_from_slice(&u16::try_from(cursor).expect("u16").to_le_bytes());
            cursor += rec.len();
        }
        raw
    }

    #[test]
    fn catalog_accumulator_enforces_byte_budget_on_sysseobjvalues_and_releases_permits() {
        let mut fixed = vec![0u8; 21]; // fixed_len = 4 + 21 = 25
        fixed[0] = VALCLASS_ADDED_COLUMN_DEFAULT;
        fixed[1..9].copy_from_slice(&42u64.to_le_bytes()); // rowset_id
        fixed[9..17].copy_from_slice(&1u64.to_le_bytes()); // sub_id (storage_column_id)
        fixed[17..21].copy_from_slice(&0i32.to_le_bytes()); // value_num = 0
        let payload = vec![0xABu8; 2000];
        let rec = craft_varlen_record(&fixed, &payload);
        let records = vec![rec.clone(), rec.clone(), rec];

        let budget = Arc::new(ByteBudget::new(8 * 1024).expect("8 KiB budget"));
        let mut acc = CatalogAccumulator::with_budget(Arc::clone(&budget));

        let mut observed = 0usize;
        let mut hit_budget_exceeded = false;
        for i in 0..8i32 {
            let raw = craft_catalog_data_page(
                100 + i,
                SYS_SEOBJVALUES_AU.0,
                SYS_SEOBJVALUES_AU.1,
                &records,
            );
            let page = Page::parse(&raw).expect("valid page");
            match acc.observe_page(u64::try_from(i).expect("u64") * PAGE_SIZE as u64, &page) {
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
        assert!(observed >= 1, "at least one page should fit in 8 KiB");
        assert!(
            hit_budget_exceeded,
            "expected BudgetExceeded on large SYS_SEOBJVALUES_AU scan"
        );
        drop(acc);
        assert_eq!(
            budget.stats().in_use,
            0,
            "dropping CatalogAccumulator must release all permits"
        );
    }

    #[test]
    fn catalog_accumulator_enforces_byte_budget_on_sysschobjs_and_releases_on_finish() {
        let mut fixed = vec![0u8; 15]; // fixed_len = 4 + 15 = 19
        fixed[0..4].copy_from_slice(&1001i32.to_le_bytes()); // object_id
        fixed[4..8].copy_from_slice(&1i32.to_le_bytes()); // schema_id (dbo)
        fixed[8] = 0; // nsclass
        fixed[9..13].copy_from_slice(&0i32.to_le_bytes()); // status (not ms_shipped)
        fixed[13..15].copy_from_slice(b"U "); // user table
        let name_utf16: Vec<u8> = "t"
            .repeat(512)
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let rec = craft_varlen_record(&fixed, &name_utf16);
        let records = vec![rec.clone(), rec.clone(), rec];

        let small_budget = Arc::new(ByteBudget::new(4 * 1024).expect("4 KiB budget"));
        let mut small_acc = CatalogAccumulator::with_budget(Arc::clone(&small_budget));
        let mut hit_budget_exceeded = false;
        for i in 0..8i32 {
            let raw =
                craft_catalog_data_page(200 + i, SYS_SCHOBJS_AU.0, SYS_SCHOBJS_AU.1, &records);
            let page = Page::parse(&raw).expect("valid page");
            if let Err(BakError::Core(CoreError::BudgetExceeded { .. })) =
                small_acc.observe_page(u64::try_from(i).expect("u64") * PAGE_SIZE as u64, &page)
            {
                hit_budget_exceeded = true;
                break;
            }
        }
        assert!(
            hit_budget_exceeded,
            "expected BudgetExceeded on large SYS_SCHOBJS_AU scan"
        );
        drop(small_acc);
        assert_eq!(small_budget.stats().in_use, 0);

        let ok_budget = Arc::new(ByteBudget::new(64 * 1024).expect("64 KiB budget"));
        let mut ok_acc = CatalogAccumulator::with_budget(Arc::clone(&ok_budget));
        let raw = craft_catalog_data_page(200, SYS_SCHOBJS_AU.0, SYS_SCHOBJS_AU.1, &records);
        ok_acc
            .observe_page(0, &Page::parse(&raw).expect("valid page"))
            .expect("fits in 64 KiB");
        assert!(ok_budget.stats().in_use > 0);
        let _discovered = ok_acc
            .finish(&AllocationIndex::default())
            .expect("finish succeeds");
        assert_eq!(
            ok_budget.stats().in_use,
            0,
            "finish() must release all CatalogAccumulator permits"
        );
    }
}
