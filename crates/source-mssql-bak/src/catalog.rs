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

use std::collections::{BTreeMap, HashMap};

use unbak_core::{Catalog, ColumnMeta, TableId, TableMeta};
use unbak_types::{LogicalType, MssqlTypeMapper, NativeType, TypeMapper};

use crate::error::{BakError, BakResult};
#[cfg(any(test, feature = "test-support"))]
use crate::page::is_zeroed_page;
use crate::page::{PAGE_SIZE, Page, PageLsn, PageType};
use crate::record::parse_record;
use crate::values::decode_utf16le_into;

/// Fixed allocation-unit `(m_objId, m_indexId)` keys for SQL Server internal system base tables.
const SYS_RSCOLS_AU: (i32, u16) = (3, 0);
const SYS_ROWSETS_AU: (i32, u16) = (5, 0);
const SYS_ALLOCUNITS_AU: (i32, u16) = (7, 0);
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
}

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

/// Result of automatic catalog discovery from a SQL Server `.bak` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredBackup {
    /// Canonical [`unbak_core::Catalog`] exposed by [`unbak_core::Source::discover`].
    pub catalog: Catalog,
    /// Physical storage layouts keyed by [`TableId`] for page routing and record decoding.
    pub layouts: BTreeMap<TableId, TablePhysicalLayout>,
    /// Checkpoint LSN extracted from the database boot page `(1:9)` (`dbi_checkptLSN`), if present.
    pub checkpoint_lsn: Option<PageLsn>,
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
}

struct SysAllocUnitRow {
    auid: u64,
    alloc_type: u8,
    owner_hobt_id: u64,
    data_pages: i64,
}

struct SysColParRow {
    col_id: i32,
    name: String,
    xtype: u8,
    max_length: i16,
    precision: u8,
    scale: u8,
    nullable: bool,
}

#[derive(Clone, Copy)]
struct SysRsColRow {
    ordkey: u16,
    leaf_offset: i16,
    leaf_null_bit: u16,
    leaf_bit_position: u8,
}

/// Streaming accumulator for automatic SQL Server system catalog discovery fed one parsed
/// 8 KiB [`Page`] at a time without retaining raw page buffers in memory.
#[derive(Default)]
pub struct CatalogAccumulator {
    database_name: Option<String>,
    checkpoint_lsn: Option<PageLsn>,
    owners: HashMap<i32, String>,
    objects: Vec<SysObjectRow>,
    rowsets: Vec<SysRowsetRow>,
    alloc_units: Vec<SysAllocUnitRow>,
    colpars: HashMap<i32, Vec<SysColParRow>>,
    rscols: HashMap<u64, HashMap<i32, SysRsColRow>>,
    scratch: String,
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
            .finish_non_exhaustive()
    }
}

impl CatalogAccumulator {
    /// Construct an empty [`CatalogAccumulator`].
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Return the checkpoint LSN observed on boot page `(1:9)`, if already encountered.
    #[must_use]
    pub const fn checkpoint_lsn(&self) -> Option<PageLsn> {
        self.checkpoint_lsn
    }

    /// Observe a single parsed non-zero 8 KiB SQL Server [`Page`].
    ///
    /// # Errors
    /// Returns [`BakError`] if a boot page or system base table page is malformed.
    pub fn observe_page(&mut self, page: &Page<'_>) -> BakResult<()> {
        let hdr = page.header();

        // Boot page (1:9) carries the database name (`dbi_dbname`) and checkpoint LSN.
        if hdr.page_type == PageType::Boot && hdr.file_id == 1 && hdr.page_id == 9 {
            if let Some(name) = parse_boot_database_name(page, &mut self.scratch)? {
                self.database_name = Some(name);
            }
            if let Some(lsn) = parse_boot_checkpoint_lsn(page)? {
                self.checkpoint_lsn = Some(lsn);
            }
            return Ok(());
        }

        if hdr.page_type != PageType::Data {
            return Ok(());
        }

        let key = (hdr.obj_id, hdr.index_id);
        match key {
            SYS_OWNERS_AU => parse_sysowners_page(page, &mut self.owners, &mut self.scratch)?,
            SYS_SCHOBJS_AU => parse_sysschobjs_page(page, &mut self.objects, &mut self.scratch)?,
            SYS_ROWSETS_AU => parse_sysrowsets_page(page, &mut self.rowsets)?,
            SYS_ALLOCUNITS_AU => parse_sysallocunits_page(page, &mut self.alloc_units)?,
            SYS_COLPARS_AU => parse_syscolpars_page(page, &mut self.colpars, &mut self.scratch)?,
            SYS_RSCOLS_AU => parse_sysrscols_page(page, &mut self.rscols)?,
            _ => {}
        }
        Ok(())
    }

    /// Finalize catalog discovery and build the deterministic [`DiscoveredBackup`].
    ///
    /// # Errors
    /// Returns [`BakError`] if system catalog metadata is inconsistent or a discovered column type
    /// is unsupported by [`MssqlTypeMapper`].
    #[expect(clippy::too_many_lines)]
    pub fn finish(self) -> BakResult<DiscoveredBackup> {
        let Self {
            database_name,
            checkpoint_lsn,
            owners,
            objects,
            rowsets,
            alloc_units,
            colpars,
            rscols,
            scratch: _,
        } = self;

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

        let mapper = MssqlTypeMapper;
        let mut table_metas: Vec<TableMeta> = Vec::new();
        let mut layouts: BTreeMap<TableId, TablePhysicalLayout> = BTreeMap::new();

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

            for rs in obj_rowsets {
                if primary_hobt.is_none() {
                    primary_hobt = Some(rs.hobt_id);
                }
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
            let Some(raw_cols) = colpars.get(&obj.object_id) else {
                continue;
            };
            let rscol_map = rscols.get(&hobt_id);

            let mut sorted_cols: Vec<&SysColParRow> = raw_cols.iter().collect();
            sorted_cols.sort_by_key(|c| c.col_id);

            let mut physical_cols = Vec::with_capacity(sorted_cols.len());
            let mut meta_cols = Vec::with_capacity(sorted_cols.len());
            let mut pk_entries: Vec<(u16, String)> = Vec::new();
            let mut bit_counts_by_offset: HashMap<i16, u8> = HashMap::new();

            for (ordinal_idx, col) in sorted_cols.iter().enumerate() {
                let sql_type = sql_type_name_from_xtype(col.xtype).ok_or(BakError::Catalog {
                    detail: "unrecognized SQL Server system_type_id in syscolpars",
                })?;
                let native = build_native_type(sql_type, col.max_length, col.precision, col.scale)?;
                let logical_type = mapper
                    .to_logical(&native)
                    .map_err(|e| BakError::Core(e.into()))?;

                let rscol = rscol_map.and_then(|m| m.get(&col.col_id).copied()).ok_or(
                    BakError::Catalog {
                        detail: "missing sysrscols physical column layout entry",
                    },
                )?;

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
                });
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
                },
            );
        }

        // Deterministic ordering independent of page scan order.
        table_metas.sort_by(|a, b| a.id.cmp(&b.id));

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
        })
    }
}

/// Discover database metadata, user tables, column types, and physical storage layouts directly
/// from the 8 KiB SQL Server pages extracted out of a `.bak` MTF stream.
///
/// # Errors
/// Returns [`BakError`] if system catalog pages are corrupt or a discovered column type is
/// unsupported by [`MssqlTypeMapper`].
#[cfg(any(test, feature = "test-support"))]
pub fn discover_catalog(pages: &[&[u8]]) -> BakResult<DiscoveredBackup> {
    let mut acc = CatalogAccumulator::new();
    for &raw_page in pages {
        if raw_page.len() != PAGE_SIZE || is_zeroed_page(raw_page) {
            continue;
        }
        let page = Page::parse(raw_page)?;
        acc.observe_page(&page)?;
    }
    acc.finish()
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
    let lsn = PageLsn {
        vlf_seq: u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]),
        block_offset: u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]),
        slot_number: u16::from_le_bytes([raw[8], raw[9]]),
    };
    if lsn.is_zero() {
        Ok(None)
    } else {
        Ok(Some(lsn))
    }
}

fn parse_boot_database_name(page: &Page<'_>, scratch: &mut String) -> BakResult<Option<String>> {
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
        Ok(Some(trimmed.to_owned()))
    }
}

fn parse_sysowners_page(
    page: &Page<'_>,
    owners: &mut HashMap<i32, String>,
    scratch: &mut String,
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
        let id_bytes = rec.fixed_slice(4, 4)?;
        let id = i32::from_le_bytes([id_bytes[0], id_bytes[1], id_bytes[2], id_bytes[3]]);
        let name_var = rec.var_slice(0)?;
        if !name_var.is_complex && !name_var.bytes.is_empty() {
            let name = decode_utf16le_into(name_var.bytes, scratch, "sysowners.name", "nvarchar")?;
            owners.insert(id, name.to_owned());
        }
    }
    Ok(())
}

fn parse_sysschobjs_page(
    page: &Page<'_>,
    objects: &mut Vec<SysObjectRow>,
    scratch: &mut String,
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
        let status_bytes = rec.fixed_slice(13, 4)?;
        let status = i32::from_le_bytes([
            status_bytes[0],
            status_bytes[1],
            status_bytes[2],
            status_bytes[3],
        ]);
        if (status & STATUS_IS_MS_SHIPPED) != 0 {
            continue;
        }
        let nsid_bytes = rec.fixed_slice(8, 4)?;
        let schema_id =
            i32::from_le_bytes([nsid_bytes[0], nsid_bytes[1], nsid_bytes[2], nsid_bytes[3]]);
        if schema_id == SYS_SCHEMA_ID {
            continue;
        }
        let oid_bytes = rec.fixed_slice(4, 4)?;
        let object_id =
            i32::from_le_bytes([oid_bytes[0], oid_bytes[1], oid_bytes[2], oid_bytes[3]]);
        let name_var = rec.var_slice(0)?;
        if name_var.is_complex || name_var.bytes.is_empty() {
            continue;
        }
        let name = decode_utf16le_into(name_var.bytes, scratch, "sysschobjs.name", "nvarchar")?;
        objects.push(SysObjectRow {
            object_id,
            schema_id,
            name: name.to_owned(),
        });
    }
    Ok(())
}

fn parse_sysrowsets_page(page: &Page<'_>, rowsets: &mut Vec<SysRowsetRow>) -> BakResult<()> {
    let hdr = page.header();
    for slot in 0..hdr.slot_count {
        let Some(raw) = page.record_slice(slot)? else {
            continue;
        };
        let rec = parse_record(raw, hdr.file_id, hdr.page_id, slot)?;
        if !rec.record_type().is_live_data() || rec.fixed_len() < 39 {
            continue;
        }
        let rsid_b = rec.fixed_slice(4, 8)?;
        let hobt_id = u64::from_le_bytes([
            rsid_b[0], rsid_b[1], rsid_b[2], rsid_b[3], rsid_b[4], rsid_b[5], rsid_b[6], rsid_b[7],
        ]);
        let oid_b = rec.fixed_slice(13, 4)?;
        let object_id = i32::from_le_bytes([oid_b[0], oid_b[1], oid_b[2], oid_b[3]]);
        let idx_b = rec.fixed_slice(17, 4)?;
        let index_id = i32::from_le_bytes([idx_b[0], idx_b[1], idx_b[2], idx_b[3]]);
        let rows_b = rec.fixed_slice(31, 8)?;
        let row_count = i64::from_le_bytes([
            rows_b[0], rows_b[1], rows_b[2], rows_b[3], rows_b[4], rows_b[5], rows_b[6], rows_b[7],
        ]);
        rowsets.push(SysRowsetRow {
            hobt_id,
            object_id,
            index_id,
            row_count,
        });
    }
    Ok(())
}

fn parse_sysallocunits_page(
    page: &Page<'_>,
    alloc_units: &mut Vec<SysAllocUnitRow>,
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
        let auid_b = rec.fixed_slice(4, 8)?;
        let auid = u64::from_le_bytes([
            auid_b[0], auid_b[1], auid_b[2], auid_b[3], auid_b[4], auid_b[5], auid_b[6], auid_b[7],
        ]);
        let owner_b = rec.fixed_slice(13, 8)?;
        let owner_hobt_id = u64::from_le_bytes([
            owner_b[0], owner_b[1], owner_b[2], owner_b[3], owner_b[4], owner_b[5], owner_b[6],
            owner_b[7],
        ]);
        let dpages_b = rec.fixed_slice(53, 8)?;
        let data_pages = i64::from_le_bytes([
            dpages_b[0],
            dpages_b[1],
            dpages_b[2],
            dpages_b[3],
            dpages_b[4],
            dpages_b[5],
            dpages_b[6],
            dpages_b[7],
        ]);
        alloc_units.push(SysAllocUnitRow {
            auid,
            alloc_type,
            owner_hobt_id,
            data_pages,
        });
    }
    Ok(())
}

fn parse_syscolpars_page(
    page: &Page<'_>,
    colpars: &mut HashMap<i32, Vec<SysColParRow>>,
    scratch: &mut String,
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
        let num_b = rec.fixed_slice(8, 2)?;
        let number = i16::from_le_bytes([num_b[0], num_b[1]]);
        // `number == 0` identifies table columns (non-zero is procedure parameters).
        if number != 0 {
            continue;
        }
        let oid_b = rec.fixed_slice(4, 4)?;
        let object_id = i32::from_le_bytes([oid_b[0], oid_b[1], oid_b[2], oid_b[3]]);
        let cid_b = rec.fixed_slice(10, 4)?;
        let col_id = i32::from_le_bytes([cid_b[0], cid_b[1], cid_b[2], cid_b[3]]);
        let xtype = rec.fixed_slice(14, 1)?[0];
        let len_b = rec.fixed_slice(19, 2)?;
        let max_length = i16::from_le_bytes([len_b[0], len_b[1]]);
        let precision = rec.fixed_slice(21, 1)?[0];
        let scale = rec.fixed_slice(22, 1)?[0];
        let status_b = rec.fixed_slice(27, 4)?;
        let status = u32::from_le_bytes([status_b[0], status_b[1], status_b[2], status_b[3]]);
        // Bit 0 (`0x01`) of `syscolpars.status` is NOT NULL.
        let nullable = (status & 0x01) == 0;

        let name_var = rec.var_slice(0)?;
        if name_var.is_complex || name_var.bytes.is_empty() {
            continue;
        }
        let name = decode_utf16le_into(name_var.bytes, scratch, "syscolpars.name", "nvarchar")?;
        colpars.entry(object_id).or_default().push(SysColParRow {
            col_id,
            name: name.to_owned(),
            xtype,
            max_length,
            precision,
            scale,
            nullable,
        });
    }
    Ok(())
}

fn parse_sysrscols_page(
    page: &Page<'_>,
    rscols: &mut HashMap<u64, HashMap<i32, SysRsColRow>>,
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
        let rsid_b = rec.fixed_slice(4, 8)?;
        let hobt_id = u64::from_le_bytes([
            rsid_b[0], rsid_b[1], rsid_b[2], rsid_b[3], rsid_b[4], rsid_b[5], rsid_b[6], rsid_b[7],
        ]);
        let hbcol_b = rec.fixed_slice(16, 4)?;
        let hbcolid = i32::from_le_bytes([hbcol_b[0], hbcol_b[1], hbcol_b[2], hbcol_b[3]]);
        let ord_b = rec.fixed_slice(36, 2)?;
        let ordkey = u16::from_le_bytes([ord_b[0], ord_b[1]]);
        let off_b = rec.fixed_slice(44, 2)?;
        let leaf_offset = i16::from_le_bytes([off_b[0], off_b[1]]);
        let nb_b = rec.fixed_slice(48, 2)?;
        let leaf_null_bit = u16::from_le_bytes([nb_b[0], nb_b[1]]);
        let bp_b = rec.fixed_slice(52, 2)?;
        let leaf_bit_position = u8::try_from(u16::from_le_bytes([bp_b[0], bp_b[1]])).unwrap_or(0);

        rscols.entry(hobt_id).or_default().insert(
            hbcolid,
            SysRsColRow {
                ordkey,
                leaf_offset,
                leaf_null_bit,
                leaf_bit_position,
            },
        );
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
        _ => None,
    }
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
}
