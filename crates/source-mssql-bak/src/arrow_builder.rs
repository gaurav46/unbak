//! Projected Apache Arrow [`RecordBatch`] builder with mandatory projection pushdown (ADR 0006).
//!
//! Only columns present in the active [`unbak_core::Projection`] are constructed, sliced from
//! records (uncompressed or `ROW`-compressed `CD`), LOB-resolved, decoded, or buffered.
//! Unselected columns are never read, LOB-fetched, or allocated.

use std::sync::Arc;

use arrow_array::ArrayRef;
use arrow_array::RecordBatch;
use arrow_array::builder::{
    BinaryBuilder, BooleanBuilder, Date32Builder, Decimal128Builder, FixedSizeBinaryBuilder,
    Float32Builder, Float64Builder, Int16Builder, Int32Builder, Int64Builder, StringBuilder,
    Time64NanosecondBuilder, TimestampMicrosecondBuilder, TimestampNanosecondBuilder, UInt8Builder,
};
use arrow_schema::SchemaRef;
use unbak_core::{ByteBudget, Error as CoreError};
use unbak_types::LogicalType;

use crate::catalog::PhysicalColumn;
use crate::error::{BakError, BakResult};
use crate::lob::{LobStoreRef, ParsedComplexPointer, parse_complex_pointer};
use crate::page::Page;
use crate::page_compression::{
    PageCompressionInfoRef, ResolvedPageColumn, is_page_compressed, resolve_page_cd_column_ref,
};
use crate::record::{ParsedRecord, parse_record};
use crate::record_cd::{
    CdColumnValue, CdRecordScratch, ParsedCdRecordRef, decode_cd_bigint, decode_cd_char_into,
    decode_cd_date, decode_cd_datetime_us, decode_cd_datetime2_ns, decode_cd_datetime2_us,
    decode_cd_decimal, decode_cd_fixed_binary, decode_cd_float, decode_cd_int, decode_cd_money,
    decode_cd_nchar_into, decode_cd_real, decode_cd_smalldatetime_us, decode_cd_smallint,
    decode_cd_smallmoney, decode_cd_time_ns, decode_cd_tinyint, decode_cd_uniqueidentifier,
    is_cd_record, parse_cd_record_into, parse_cd_record_page_into,
};
use crate::values::{
    decode_bigint, decode_bit, decode_cp1252_into, decode_date, decode_datetime_us,
    decode_datetime2_ns, decode_datetime2_us, decode_decimal, decode_float, decode_int,
    decode_money, decode_real, decode_smalldatetime_us, decode_smallint, decode_smallmoney,
    decode_time_ns, decode_tinyint, decode_uniqueidentifier, decode_utf16le_into,
};

/// Wire-decoding strategy pre-resolved once per projected column at batch-builder construction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ColumnEncoding {
    Bit { bit_position: u8 },
    TinyInt,
    SmallInt,
    Int,
    BigInt,
    Real,
    Float,
    Decimal,
    Numeric,
    Money,
    SmallMoney,
    Char { fixed_len: Option<usize> },
    Varchar,
    NChar { fixed_char_len: Option<usize> },
    NVarchar,
    FixedBinary { fixed_len: Option<usize> },
    VarBinary,
    UniqueIdentifier,
    Date,
    Time { scale: u8 },
    DateTime,
    SmallDateTime,
    DateTime2Us { scale: u8 },
    DateTime2Ns,
}

enum ColumnBuilderKind {
    Boolean(BooleanBuilder),
    UInt8(UInt8Builder),
    Int16(Int16Builder),
    Int32(Int32Builder),
    Int64(Int64Builder),
    Float32(Float32Builder),
    Float64(Float64Builder),
    Decimal128 {
        builder: Decimal128Builder,
        precision: u8,
        scale: i8,
    },
    Utf8(StringBuilder),
    Binary(BinaryBuilder),
    FixedSizeBinary(FixedSizeBinaryBuilder),
    Date32(Date32Builder),
    Time64Nanosecond(Time64NanosecondBuilder),
    TimestampMicrosecond(TimestampMicrosecondBuilder),
    TimestampNanosecond(TimestampNanosecondBuilder),
}

struct CdErrorDetails {
    non_bit_builder: &'static str,
    complex_on_bit: &'static str,
    missing_lob_store: &'static str,
}

const ROW_CD_ERRORS: CdErrorDetails = CdErrorDetails {
    non_bit_builder: "CD bit value encountered for non-bit Arrow builder",
    complex_on_bit: "CD long column is invalid for bit column",
    missing_lob_store: "complex CD row-overflow/LOB column encountered without LobPageStore",
};

const PAGE_CD_ERRORS: CdErrorDetails = CdErrorDetails {
    non_bit_builder: "PAGE CD bit value encountered for non-bit Arrow builder",
    complex_on_bit: "PAGE CD complex column is invalid for bit column",
    missing_lob_store: "complex PAGE CD row-overflow/LOB column encountered without LobPageStore",
};

const INITIAL_VARLEN_BYTES_PER_ROW: usize = 64;

struct ProjectedColumnSlot {
    meta: PhysicalColumn,
    encoding: ColumnEncoding,
    builder: ColumnBuilderKind,
}

/// Stateful Arrow [`RecordBatch`] builder covering strictly the projected column subset.
pub struct ProjectedBatchBuilder {
    schema: SchemaRef,
    slots: Vec<ProjectedColumnSlot>,
    max_cd_ordinal: Option<usize>,
    row_count: usize,
    estimated_bytes: usize,
    string_scratch: String,
    binary_scratch: Vec<u8>,
    page_symbol_scratch: Vec<u8>,
}

impl ProjectedBatchBuilder {
    /// Construct a new batch builder with zero initial column buffer capacity for the exact
    /// ordered `projected_columns` and `schema`.
    ///
    /// # Errors
    /// Returns [`BakError`] if any projected column's type combination is unsupported.
    pub fn new(schema: SchemaRef, projected_columns: &[PhysicalColumn]) -> BakResult<Self> {
        Self::with_capacities(schema, projected_columns, 0, 0)
    }

    /// Construct a new batch builder pre-sized from bounded batch byte and row hints.
    ///
    /// When `target_batch_bytes == 0` or `max_rows == Some(0)`, column builders are initialized
    /// with zero capacity to avoid over-allocation on tight budgets or empty samples.
    ///
    /// # Errors
    /// Returns [`BakError`] if any projected column's type combination is unsupported.
    pub fn with_capacity_hint(
        schema: SchemaRef,
        projected_columns: &[PhysicalColumn],
        target_batch_bytes: usize,
        max_rows: Option<usize>,
    ) -> BakResult<Self> {
        let (row_capacity, data_capacity) =
            compute_initial_capacities(projected_columns, target_batch_bytes, max_rows);
        Self::with_capacities(schema, projected_columns, row_capacity, data_capacity)
    }

    fn with_capacities(
        schema: SchemaRef,
        projected_columns: &[PhysicalColumn],
        row_capacity: usize,
        data_capacity: usize,
    ) -> BakResult<Self> {
        let mut slots = Vec::with_capacity(projected_columns.len());
        let mut max_cd_ordinal: Option<usize> = None;

        for col in projected_columns {
            let encoding = resolve_encoding(col)?;
            let builder = make_builder(&col.logical_type, row_capacity, data_capacity)?;
            max_cd_ordinal = Some(max_cd_ordinal.map_or(col.cd_ordinal, |m| m.max(col.cd_ordinal)));
            slots.push(ProjectedColumnSlot {
                meta: col.clone(),
                encoding,
                builder,
            });
        }

        Ok(Self {
            schema,
            slots,
            max_cd_ordinal,
            row_count: 0,
            estimated_bytes: 0,
            string_scratch: String::with_capacity(256),
            binary_scratch: Vec::new(),
            page_symbol_scratch: Vec::new(),
        })
    }

    /// Highest 0-based CD column ordinal across all projected columns, or `None` if no columns are
    /// projected.
    #[must_use]
    pub(crate) const fn max_projected_cd_ordinal(&self) -> Option<usize> {
        self.max_cd_ordinal
    }

    /// Number of rows currently buffered in this batch builder.
    #[must_use]
    pub fn row_count(&self) -> usize {
        self.row_count
    }

    /// Approximate accumulated payload bytes buffered across all projected column builders.
    #[must_use]
    pub fn estimated_bytes(&self) -> usize {
        self.estimated_bytes
    }

    pub(crate) fn append_record_with_lob_reserve(
        &mut self,
        record: &ParsedRecord<'_>,
        mut lob_store: Option<&mut LobStoreRef<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        lob_reserved_bytes: usize,
    ) -> BakResult<()> {
        let mut row_bytes = 0usize;

        for slot in &mut self.slots {
            if record.is_null(slot.meta.leaf_null_bit) {
                append_null(&mut slot.builder);
                continue;
            }

            if slot.meta.leaf_offset >= 0 {
                let offset =
                    usize::try_from(slot.meta.leaf_offset).map_err(|_| BakError::Overflow {
                        context: "fixed_leaf_offset",
                    })?;
                let len =
                    usize::try_from(slot.meta.max_length).map_err(|_| BakError::InvalidValue {
                        column: slot.meta.name.clone(),
                        sql_type: slot.meta.sql_type.clone(),
                        detail: "fixed column has negative max_length",
                    })?;
                let raw = record.fixed_slice(offset, len)?;
                row_bytes = row_bytes.saturating_add(raw.len().saturating_add(8));
                append_value(
                    &mut slot.builder,
                    slot.encoding,
                    raw,
                    &slot.meta.name,
                    &slot.meta.sql_type,
                    &mut self.string_scratch,
                )?;
            } else {
                let neg = i32::from(slot.meta.leaf_offset)
                    .checked_neg()
                    .and_then(|v| v.checked_sub(1))
                    .ok_or(BakError::Overflow {
                        context: "var_column_index",
                    })?;
                let var_idx = usize::try_from(neg).map_err(|_| BakError::Overflow {
                    context: "var_column_index_usize",
                })?;
                let var_slice = record.var_slice(var_idx)?;
                if var_slice.is_complex {
                    let store = lob_store.as_deref_mut().ok_or(BakError::UnsupportedFeature {
                        detail: "complex row-overflow/LOB column encountered without LobPageStore",
                    })?;
                    let reassembled = store.resolve_complex_column_with_reserve(
                        var_slice.bytes,
                        max_lob_bytes,
                        budget,
                        lob_reserved_bytes,
                    )?;
                    let raw = reassembled.as_bytes();
                    row_bytes = row_bytes.saturating_add(raw.len().saturating_add(8));
                    append_value(
                        &mut slot.builder,
                        slot.encoding,
                        raw,
                        &slot.meta.name,
                        &slot.meta.sql_type,
                        &mut self.string_scratch,
                    )?;
                } else {
                    let raw = var_slice.bytes;
                    row_bytes = row_bytes.saturating_add(raw.len().saturating_add(8));
                    append_value(
                        &mut slot.builder,
                        slot.encoding,
                        raw,
                        &slot.meta.name,
                        &slot.meta.sql_type,
                        &mut self.string_scratch,
                    )?;
                }
            }
        }

        self.row_count += 1;
        self.estimated_bytes = self.estimated_bytes.saturating_add(row_bytes);
        Ok(())
    }

    /// Returns `true` if at least one projected column is variable-length (`leaf_offset < 0`).
    #[must_use]
    pub(crate) fn has_projected_var_columns(&self) -> bool {
        self.slots.iter().any(|s| s.meta.leaf_offset < 0)
    }

    /// Inspect live records on `page` (starting at `resume_slot`, up to `max_live_rows`) and
    /// collect parsed complex variable-column pointers for ONLY the projected columns (ADR 0006).
    ///
    /// Does not mutate Arrow column builders or row counts. Returns the number of live rows
    /// inspected on `page`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn collect_complex_pointers_in_page(
        &mut self,
        page: &Page<'_>,
        cd_bit_mask: &[bool],
        resume_slot: Option<u16>,
        max_live_rows: Option<usize>,
        out: &mut Vec<ParsedComplexPointer>,
        cd_row_scratch: &mut CdRecordScratch,
        cd_anchor_scratch: &mut CdRecordScratch,
    ) -> BakResult<usize> {
        let hdr = page.header();
        let max_cd_col = self.max_projected_cd_ordinal();
        let page_ci = if is_page_compressed(page) {
            Some(PageCompressionInfoRef::parse_into(
                page,
                cd_bit_mask,
                max_cd_col,
                cd_anchor_scratch,
            )?)
        } else {
            None
        };
        let min_slot: u16 = u16::from(page_ci.is_some());
        let start_slot = resume_slot.unwrap_or(min_slot).max(min_slot);
        let mut live_seen = 0usize;

        for slot in start_slot..hdr.slot_count {
            if max_live_rows.is_some_and(|limit| live_seen >= limit) {
                break;
            }
            let Some(rec_slice) = page.record_slice(slot)? else {
                continue;
            };
            if let Some(ci) = page_ci {
                let cd = parse_cd_record_page_into(
                    rec_slice,
                    cd_bit_mask,
                    hdr.file_id,
                    hdr.page_id,
                    slot,
                    max_cd_col,
                    cd_row_scratch,
                )?;
                if !cd.is_live_data() {
                    continue;
                }
                for col_slot in &self.slots {
                    if let ResolvedPageColumn::Complex(var_slice) = resolve_page_cd_column_ref(
                        cd,
                        ci,
                        col_slot.meta.cd_ordinal,
                        &mut self.page_symbol_scratch,
                    )? {
                        out.push(parse_complex_pointer(var_slice.bytes)?);
                    }
                }
            } else if is_cd_record(rec_slice) {
                let cd = parse_cd_record_into(
                    rec_slice,
                    cd_bit_mask,
                    hdr.file_id,
                    hdr.page_id,
                    slot,
                    max_cd_col,
                    cd_row_scratch,
                )?;
                if !cd.is_live_data() {
                    continue;
                }
                for col_slot in &self.slots {
                    if let CdColumnValue::Long(var_slice) =
                        cd.column_value(col_slot.meta.cd_ordinal)?
                        && var_slice.is_complex
                    {
                        out.push(parse_complex_pointer(var_slice.bytes)?);
                    }
                }
            } else {
                let rec = parse_record(rec_slice, hdr.file_id, hdr.page_id, slot)?;
                if !rec.record_type().is_live_data() {
                    continue;
                }
                for col_slot in &self.slots {
                    if col_slot.meta.leaf_offset >= 0 || rec.is_null(col_slot.meta.leaf_null_bit) {
                        continue;
                    }
                    let neg = i32::from(col_slot.meta.leaf_offset)
                        .checked_neg()
                        .and_then(|v| v.checked_sub(1))
                        .ok_or(BakError::Overflow {
                            context: "var_column_index",
                        })?;
                    let var_idx = usize::try_from(neg).map_err(|_| BakError::Overflow {
                        context: "var_column_index_usize",
                    })?;
                    let var_slice = rec.var_slice(var_idx)?;
                    if var_slice.is_complex {
                        out.push(parse_complex_pointer(var_slice.bytes)?);
                    }
                }
            }
            live_seen += 1;
        }
        Ok(live_seen)
    }

    pub(crate) fn append_cd_record_ref_with_lob_reserve(
        &mut self,
        record: ParsedCdRecordRef<'_, '_>,
        lob_store: Option<&mut LobStoreRef<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        lob_reserved_bytes: usize,
    ) -> BakResult<()> {
        self.append_cd_record_inner(
            record,
            None,
            lob_store,
            max_lob_bytes,
            budget,
            lob_reserved_bytes,
        )
    }

    pub(crate) fn append_page_cd_record_ref_with_lob_reserve(
        &mut self,
        record: ParsedCdRecordRef<'_, '_>,
        ci: PageCompressionInfoRef<'_, '_>,
        lob_store: Option<&mut LobStoreRef<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        lob_reserved_bytes: usize,
    ) -> BakResult<()> {
        self.append_cd_record_inner(
            record,
            Some(ci),
            lob_store,
            max_lob_bytes,
            budget,
            lob_reserved_bytes,
        )
    }

    fn append_cd_record_inner(
        &mut self,
        record: ParsedCdRecordRef<'_, '_>,
        page_ci: Option<PageCompressionInfoRef<'_, '_>>,
        mut lob_store: Option<&mut LobStoreRef<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        lob_reserved_bytes: usize,
    ) -> BakResult<()> {
        let errors = if page_ci.is_some() {
            &PAGE_CD_ERRORS
        } else {
            &ROW_CD_ERRORS
        };
        let mut row_bytes = 0usize;

        for slot in &mut self.slots {
            let resolved = match page_ci {
                Some(ci) => resolve_page_cd_column_ref(
                    record,
                    ci,
                    slot.meta.cd_ordinal,
                    &mut self.page_symbol_scratch,
                )?,
                None => resolve_row_cd_column(record, slot)?,
            };

            match resolved {
                ResolvedPageColumn::Null => {
                    append_null(&mut slot.builder);
                }
                ResolvedPageColumn::Bit(flag) => match &mut slot.builder {
                    ColumnBuilderKind::Boolean(b) => {
                        b.append_value(flag);
                        row_bytes = row_bytes.saturating_add(1);
                    }
                    _ => {
                        return Err(BakError::InvalidValue {
                            column: slot.meta.name.clone(),
                            sql_type: slot.meta.sql_type.clone(),
                            detail: errors.non_bit_builder,
                        });
                    }
                },
                ResolvedPageColumn::ZeroOrEmpty => {
                    row_bytes = row_bytes.saturating_add(1);
                    append_cd_value(
                        &mut slot.builder,
                        slot.encoding,
                        &[],
                        &slot.meta.name,
                        &slot.meta.sql_type,
                        &mut self.string_scratch,
                        &mut self.binary_scratch,
                    )?;
                }
                ResolvedPageColumn::Bytes(raw) => {
                    row_bytes = row_bytes.saturating_add(raw.len().saturating_add(8));
                    append_cd_value(
                        &mut slot.builder,
                        slot.encoding,
                        raw,
                        &slot.meta.name,
                        &slot.meta.sql_type,
                        &mut self.string_scratch,
                        &mut self.binary_scratch,
                    )?;
                }
                ResolvedPageColumn::Complex(var_slice) => {
                    if matches!(slot.encoding, ColumnEncoding::Bit { .. }) {
                        return Err(BakError::InvalidValue {
                            column: slot.meta.name.clone(),
                            sql_type: slot.meta.sql_type.clone(),
                            detail: errors.complex_on_bit,
                        });
                    }
                    let store = lob_store
                        .as_deref_mut()
                        .ok_or(BakError::UnsupportedFeature {
                            detail: errors.missing_lob_store,
                        })?;
                    let reassembled = store.resolve_complex_column_with_reserve(
                        var_slice.bytes,
                        max_lob_bytes,
                        budget,
                        lob_reserved_bytes,
                    )?;
                    let raw = reassembled.as_bytes();
                    row_bytes = row_bytes.saturating_add(raw.len().saturating_add(8));
                    append_cd_value(
                        &mut slot.builder,
                        slot.encoding,
                        raw,
                        &slot.meta.name,
                        &slot.meta.sql_type,
                        &mut self.string_scratch,
                        &mut self.binary_scratch,
                    )?;
                }
            }
        }

        self.row_count += 1;
        self.estimated_bytes = self.estimated_bytes.saturating_add(row_bytes);
        Ok(())
    }

    /// Finish all buffered rows into an Arrow [`RecordBatch`] and reset internal counters while
    /// leaving drained column builders at zero capacity (suitable for final stream flushes).
    ///
    /// # Errors
    /// Returns [`BakError::Core`] with a scrubbed [`CoreError::Arrow`] if Arrow construction fails.
    pub fn finish_batch(&mut self) -> BakResult<RecordBatch> {
        let mut arrays: Vec<ArrayRef> = Vec::with_capacity(self.slots.len());
        for slot in &mut self.slots {
            let (array, _) = finish_column_array(&mut slot.builder)?;
            arrays.push(array);
        }

        self.row_count = 0;
        self.estimated_bytes = 0;

        RecordBatch::try_new(Arc::clone(&self.schema), arrays)
            .map_err(|e| BakError::Core(CoreError::arrow("source_mssql_bak_batch", &e)))
    }

    /// Finish all buffered rows into an Arrow [`RecordBatch`], reset internal counters, and
    /// re-create column builders sized for the next batch using the finished batch's row count
    /// and variable-length payload sizes, capped by `next_target_bytes` and `remaining_rows`.
    ///
    /// When `next_target_bytes == 0`, `remaining_rows == Some(0)`, or the finished batch was
    /// empty, builders remain drained at zero capacity.
    ///
    /// # Errors
    /// Returns [`BakError`] if Arrow batch construction or builder re-initialization fails.
    pub fn finish_batch_with_next_capacity(
        &mut self,
        next_target_bytes: usize,
        remaining_rows: Option<usize>,
    ) -> BakResult<RecordBatch> {
        let prev_rows = self.row_count;
        let mut arrays: Vec<ArrayRef> = Vec::with_capacity(self.slots.len());
        let mut prev_varlen_bytes: Vec<usize> = Vec::with_capacity(self.slots.len());
        for slot in &mut self.slots {
            let (array, varlen_bytes) = finish_column_array(&mut slot.builder)?;
            arrays.push(array);
            prev_varlen_bytes.push(varlen_bytes);
        }

        self.row_count = 0;
        self.estimated_bytes = 0;

        let batch = RecordBatch::try_new(Arc::clone(&self.schema), arrays)
            .map_err(|e| BakError::Core(CoreError::arrow("source_mssql_bak_batch", &e)))?;

        self.reallocate_builders(
            prev_rows,
            &prev_varlen_bytes,
            next_target_bytes,
            remaining_rows,
        )?;

        Ok(batch)
    }

    fn reallocate_builders(
        &mut self,
        prev_rows: usize,
        prev_varlen_bytes: &[usize],
        next_target_bytes: usize,
        remaining_rows: Option<usize>,
    ) -> BakResult<()> {
        if next_target_bytes == 0 || prev_rows == 0 || remaining_rows == Some(0) {
            return Ok(());
        }

        let total_fixed_bytes = self
            .slots
            .iter()
            .map(|slot| fixed_row_bytes(&slot.meta.logical_type))
            .fold(0usize, usize::saturating_add);

        let mut next_rows = prev_rows;
        if let Some(limit) = remaining_rows {
            next_rows = next_rows.min(limit);
        }
        if let Some(max_rows) = next_target_bytes.checked_div(total_fixed_bytes) {
            next_rows = next_rows.min(max_rows);
        }
        if next_rows == 0 {
            return Ok(());
        }

        let fixed_total = next_rows.saturating_mul(total_fixed_bytes);
        let mut remaining_data_budget = next_target_bytes.saturating_sub(fixed_total);

        for (slot, &prev_data_bytes) in self.slots.iter_mut().zip(prev_varlen_bytes) {
            let data_capacity = if is_varlen_logical(&slot.meta.logical_type) {
                let scaled = if next_rows < prev_rows {
                    scale_bytes(prev_data_bytes, next_rows, prev_rows)
                } else {
                    prev_data_bytes
                };
                let cap = scaled.min(remaining_data_budget);
                remaining_data_budget = remaining_data_budget.saturating_sub(cap);
                cap
            } else {
                0
            };
            slot.builder = make_builder(&slot.meta.logical_type, next_rows, data_capacity)?;
        }
        Ok(())
    }
}

fn resolve_row_cd_column<'a>(
    record: ParsedCdRecordRef<'a, '_>,
    slot: &ProjectedColumnSlot,
) -> BakResult<ResolvedPageColumn<'a>> {
    match record.column_value(slot.meta.cd_ordinal)? {
        CdColumnValue::Null => Ok(ResolvedPageColumn::Null),
        CdColumnValue::ZeroOrEmpty => Ok(ResolvedPageColumn::ZeroOrEmpty),
        CdColumnValue::Bit(flag) => Ok(ResolvedPageColumn::Bit(flag)),
        CdColumnValue::Short(raw) => Ok(ResolvedPageColumn::Bytes(raw)),
        CdColumnValue::Long(var_slice) => {
            if matches!(slot.encoding, ColumnEncoding::Bit { .. }) {
                return Err(BakError::InvalidValue {
                    column: slot.meta.name.clone(),
                    sql_type: slot.meta.sql_type.clone(),
                    detail: ROW_CD_ERRORS.complex_on_bit,
                });
            }
            if var_slice.is_complex {
                Ok(ResolvedPageColumn::Complex(var_slice))
            } else {
                Ok(ResolvedPageColumn::Bytes(var_slice.bytes))
            }
        }
        CdColumnValue::PageSymbol(_) => Err(BakError::UnsupportedFeature {
            detail: "PAGE compression dictionary symbols (CD 0xB) require PAGE CI context",
        }),
    }
}

fn resolve_encoding(col: &PhysicalColumn) -> BakResult<ColumnEncoding> {
    match col.sql_type.as_str() {
        "bit" => Ok(ColumnEncoding::Bit {
            bit_position: col.leaf_bit_position,
        }),
        "tinyint" => Ok(ColumnEncoding::TinyInt),
        "smallint" => Ok(ColumnEncoding::SmallInt),
        "int" => Ok(ColumnEncoding::Int),
        "bigint" => Ok(ColumnEncoding::BigInt),
        "real" => Ok(ColumnEncoding::Real),
        "float" => Ok(ColumnEncoding::Float),
        "decimal" => Ok(ColumnEncoding::Decimal),
        "numeric" => Ok(ColumnEncoding::Numeric),
        "money" => Ok(ColumnEncoding::Money),
        "smallmoney" => Ok(ColumnEncoding::SmallMoney),
        "char" => Ok(ColumnEncoding::Char {
            fixed_len: usize::try_from(col.max_length).ok().filter(|&n| n > 0),
        }),
        "varchar" => Ok(ColumnEncoding::Varchar),
        "nchar" => Ok(ColumnEncoding::NChar {
            fixed_char_len: usize::try_from(col.max_length)
                .ok()
                .filter(|&n| n > 0)
                .map(|b| b / 2),
        }),
        "nvarchar" => Ok(ColumnEncoding::NVarchar),
        "binary" => Ok(ColumnEncoding::FixedBinary {
            fixed_len: usize::try_from(col.max_length).ok().filter(|&n| n > 0),
        }),
        "varbinary" => Ok(ColumnEncoding::VarBinary),
        "uniqueidentifier" => Ok(ColumnEncoding::UniqueIdentifier),
        "date" => Ok(ColumnEncoding::Date),
        "time" => Ok(ColumnEncoding::Time { scale: col.scale }),
        "datetime" => Ok(ColumnEncoding::DateTime),
        "smalldatetime" => Ok(ColumnEncoding::SmallDateTime),
        "datetime2" => match col.logical_type {
            LogicalType::TimestampMicrosecond => {
                Ok(ColumnEncoding::DateTime2Us { scale: col.scale })
            }
            LogicalType::TimestampNanosecond => Ok(ColumnEncoding::DateTime2Ns),
            _ => Err(BakError::UnsupportedFeature {
                detail: "unexpected logical type for datetime2 column",
            }),
        },
        _ => Err(BakError::UnsupportedFeature {
            detail: "SQL Server column type is not supported",
        }),
    }
}

const fn is_varlen_logical(logical: &LogicalType) -> bool {
    matches!(
        logical,
        LogicalType::Utf8 | LogicalType::LargeUtf8 | LogicalType::Binary | LogicalType::LargeBinary
    )
}

fn fixed_row_bytes(logical: &LogicalType) -> usize {
    match *logical {
        LogicalType::Boolean | LogicalType::Int8 | LogicalType::UInt8 => 1,
        LogicalType::Int16 => 2,
        LogicalType::Int32
        | LogicalType::Float32
        | LogicalType::Date32
        | LogicalType::Utf8
        | LogicalType::Binary => 4,
        LogicalType::Int64
        | LogicalType::Float64
        | LogicalType::Time64Nanosecond
        | LogicalType::TimestampMicrosecond
        | LogicalType::TimestampNanosecond
        | LogicalType::LargeUtf8
        | LogicalType::LargeBinary => 8,
        LogicalType::Decimal { .. } | LogicalType::Uuid => 16,
        LogicalType::FixedSizeBinary(len) => usize::try_from(len).unwrap_or(0),
    }
}

fn scale_bytes(bytes: usize, num: usize, den: usize) -> usize {
    if den == 0 || bytes == 0 || num == 0 {
        return 0;
    }
    u128::try_from(bytes)
        .ok()
        .and_then(|b| u128::try_from(num).ok().and_then(|n| b.checked_mul(n)))
        .and_then(|prod| u128::try_from(den).ok().map(|d| prod / d))
        .and_then(|q| usize::try_from(q).ok())
        .unwrap_or(bytes)
}

fn compute_initial_capacities(
    projected_columns: &[PhysicalColumn],
    target_batch_bytes: usize,
    max_rows: Option<usize>,
) -> (usize, usize) {
    if projected_columns.is_empty() || target_batch_bytes == 0 || max_rows == Some(0) {
        return (0, 0);
    }

    let mut total_fixed_bytes = 0usize;
    let mut est_row_bytes = 0usize;
    let mut varlen_cols = 0usize;
    for col in projected_columns {
        let fixed = fixed_row_bytes(&col.logical_type);
        total_fixed_bytes = total_fixed_bytes.saturating_add(fixed);
        if is_varlen_logical(&col.logical_type) {
            varlen_cols = varlen_cols.saturating_add(1);
            est_row_bytes =
                est_row_bytes.saturating_add(fixed.saturating_add(INITIAL_VARLEN_BYTES_PER_ROW));
        } else {
            est_row_bytes = est_row_bytes.saturating_add(fixed.max(8));
        }
    }

    let est_row_bytes = est_row_bytes.max(1);
    let mut row_capacity = target_batch_bytes / est_row_bytes;
    if let Some(limit) = max_rows {
        row_capacity = row_capacity.min(limit);
    }
    if row_capacity == 0 {
        return (0, 0);
    }

    let fixed_total = row_capacity.saturating_mul(total_fixed_bytes);
    let remaining_bytes = target_batch_bytes.saturating_sub(fixed_total);
    let varlen_data_capacity = remaining_bytes
        .checked_div(varlen_cols)
        .map_or(0, |per_col| {
            per_col.min(row_capacity.saturating_mul(INITIAL_VARLEN_BYTES_PER_ROW))
        });

    (row_capacity, varlen_data_capacity)
}

fn make_builder(
    logical_type: &LogicalType,
    row_capacity: usize,
    data_capacity: usize,
) -> BakResult<ColumnBuilderKind> {
    match *logical_type {
        LogicalType::Boolean => Ok(ColumnBuilderKind::Boolean(BooleanBuilder::with_capacity(
            row_capacity,
        ))),
        LogicalType::UInt8 => Ok(ColumnBuilderKind::UInt8(UInt8Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Int16 => Ok(ColumnBuilderKind::Int16(Int16Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Int32 => Ok(ColumnBuilderKind::Int32(Int32Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Int64 => Ok(ColumnBuilderKind::Int64(Int64Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Float32 => Ok(ColumnBuilderKind::Float32(Float32Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Float64 => Ok(ColumnBuilderKind::Float64(Float64Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Decimal { precision, scale } => Ok(ColumnBuilderKind::Decimal128 {
            builder: Decimal128Builder::with_capacity(row_capacity),
            precision,
            scale,
        }),
        LogicalType::Utf8 => Ok(ColumnBuilderKind::Utf8(StringBuilder::with_capacity(
            row_capacity,
            data_capacity,
        ))),
        LogicalType::Binary => Ok(ColumnBuilderKind::Binary(BinaryBuilder::with_capacity(
            row_capacity,
            data_capacity,
        ))),
        LogicalType::FixedSizeBinary(len) => {
            if len < 0 {
                return Err(BakError::UnsupportedFeature {
                    detail: "negative fixed-size binary width",
                });
            }
            Ok(ColumnBuilderKind::FixedSizeBinary(
                FixedSizeBinaryBuilder::with_capacity(row_capacity, len),
            ))
        }
        LogicalType::Uuid => Ok(ColumnBuilderKind::FixedSizeBinary(
            FixedSizeBinaryBuilder::with_capacity(row_capacity, 16),
        )),
        LogicalType::Date32 => Ok(ColumnBuilderKind::Date32(Date32Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Time64Nanosecond => Ok(ColumnBuilderKind::Time64Nanosecond(
            Time64NanosecondBuilder::with_capacity(row_capacity),
        )),
        LogicalType::TimestampMicrosecond => Ok(ColumnBuilderKind::TimestampMicrosecond(
            TimestampMicrosecondBuilder::with_capacity(row_capacity),
        )),
        LogicalType::TimestampNanosecond => Ok(ColumnBuilderKind::TimestampNanosecond(
            TimestampNanosecondBuilder::with_capacity(row_capacity),
        )),
        _ => Err(BakError::UnsupportedFeature {
            detail: "logical type has no Arrow builder in source-mssql-bak",
        }),
    }
}

fn append_null(builder: &mut ColumnBuilderKind) {
    match builder {
        ColumnBuilderKind::Boolean(b) => b.append_null(),
        ColumnBuilderKind::UInt8(b) => b.append_null(),
        ColumnBuilderKind::Int16(b) => b.append_null(),
        ColumnBuilderKind::Int32(b) => b.append_null(),
        ColumnBuilderKind::Int64(b) => b.append_null(),
        ColumnBuilderKind::Float32(b) => b.append_null(),
        ColumnBuilderKind::Float64(b) => b.append_null(),
        ColumnBuilderKind::Decimal128 { builder: b, .. } => b.append_null(),
        ColumnBuilderKind::Utf8(b) => b.append_null(),
        ColumnBuilderKind::Binary(b) => b.append_null(),
        ColumnBuilderKind::FixedSizeBinary(b) => b.append_null(),
        ColumnBuilderKind::Date32(b) => b.append_null(),
        ColumnBuilderKind::Time64Nanosecond(b) => b.append_null(),
        ColumnBuilderKind::TimestampMicrosecond(b) => b.append_null(),
        ColumnBuilderKind::TimestampNanosecond(b) => b.append_null(),
    }
}

fn append_value(
    builder: &mut ColumnBuilderKind,
    encoding: ColumnEncoding,
    raw: &[u8],
    column: &str,
    sql_type: &str,
    scratch: &mut String,
) -> BakResult<()> {
    match (encoding, builder) {
        (ColumnEncoding::Bit { bit_position }, ColumnBuilderKind::Boolean(b)) => {
            b.append_value(decode_bit(raw, bit_position, column)?);
        }
        (ColumnEncoding::TinyInt, ColumnBuilderKind::UInt8(b)) => {
            b.append_value(decode_tinyint(raw, column)?);
        }
        (ColumnEncoding::SmallInt, ColumnBuilderKind::Int16(b)) => {
            b.append_value(decode_smallint(raw, column)?);
        }
        (ColumnEncoding::Int, ColumnBuilderKind::Int32(b)) => {
            b.append_value(decode_int(raw, column)?);
        }
        (ColumnEncoding::BigInt, ColumnBuilderKind::Int64(b)) => {
            b.append_value(decode_bigint(raw, column)?);
        }
        (ColumnEncoding::Real, ColumnBuilderKind::Float32(b)) => {
            b.append_value(decode_real(raw, column)?);
        }
        (ColumnEncoding::Float, ColumnBuilderKind::Float64(b)) => {
            b.append_value(decode_float(raw, column)?);
        }
        (
            ColumnEncoding::Decimal | ColumnEncoding::Numeric,
            ColumnBuilderKind::Decimal128 { builder: b, .. },
        ) => {
            b.append_value(decode_decimal(raw, column, sql_type)?);
        }
        (ColumnEncoding::Money, ColumnBuilderKind::Decimal128 { builder: b, .. }) => {
            b.append_value(decode_money(raw, column)?);
        }
        (ColumnEncoding::SmallMoney, ColumnBuilderKind::Decimal128 { builder: b, .. }) => {
            b.append_value(decode_smallmoney(raw, column)?);
        }
        (ColumnEncoding::Char { .. } | ColumnEncoding::Varchar, ColumnBuilderKind::Utf8(b)) => {
            let s = decode_cp1252_into(raw, scratch);
            b.append_value(s);
        }
        (ColumnEncoding::NChar { .. } | ColumnEncoding::NVarchar, ColumnBuilderKind::Utf8(b)) => {
            let s = decode_utf16le_into(raw, scratch, column, sql_type)?;
            b.append_value(s);
        }
        (ColumnEncoding::FixedBinary { .. }, ColumnBuilderKind::FixedSizeBinary(b)) => {
            b.append_value(raw)
                .map_err(|e| BakError::Core(CoreError::arrow("fixed_size_binary", &e)))?;
        }
        (
            ColumnEncoding::FixedBinary { .. } | ColumnEncoding::VarBinary,
            ColumnBuilderKind::Binary(b),
        ) => {
            b.append_value(raw);
        }
        (ColumnEncoding::UniqueIdentifier, ColumnBuilderKind::FixedSizeBinary(b)) => {
            let rfc = decode_uniqueidentifier(raw, column)?;
            b.append_value(rfc)
                .map_err(|e| BakError::Core(CoreError::arrow("uuid_fixed_size_binary", &e)))?;
        }
        (ColumnEncoding::Date, ColumnBuilderKind::Date32(b)) => {
            b.append_value(decode_date(raw, column)?);
        }
        (ColumnEncoding::Time { scale }, ColumnBuilderKind::Time64Nanosecond(b)) => {
            b.append_value(decode_time_ns(raw, scale, column)?);
        }
        (ColumnEncoding::DateTime, ColumnBuilderKind::TimestampMicrosecond(b)) => {
            b.append_value(decode_datetime_us(raw, column)?);
        }
        (ColumnEncoding::SmallDateTime, ColumnBuilderKind::TimestampMicrosecond(b)) => {
            b.append_value(decode_smalldatetime_us(raw, column)?);
        }
        (ColumnEncoding::DateTime2Us { scale }, ColumnBuilderKind::TimestampMicrosecond(b)) => {
            b.append_value(decode_datetime2_us(raw, scale, column)?);
        }
        (ColumnEncoding::DateTime2Ns, ColumnBuilderKind::TimestampNanosecond(b)) => {
            b.append_value(decode_datetime2_ns(raw, column)?);
        }
        _ => {
            return Err(BakError::Core(CoreError::bug(
                "mismatched SQL Server column encoding and Arrow builder variant",
            )));
        }
    }
    Ok(())
}

#[allow(clippy::too_many_lines)]
fn append_cd_value(
    builder: &mut ColumnBuilderKind,
    encoding: ColumnEncoding,
    raw: &[u8],
    column: &str,
    sql_type: &str,
    scratch: &mut String,
    binary_scratch: &mut Vec<u8>,
) -> BakResult<()> {
    match (encoding, builder) {
        (ColumnEncoding::Bit { .. }, ColumnBuilderKind::Boolean(b)) => {
            if raw.len() > 1 {
                return Err(BakError::InvalidValue {
                    column: column.to_owned(),
                    sql_type: sql_type.to_owned(),
                    detail: "CD bit payload exceeds 1 byte",
                });
            }
            b.append_value(raw.first().is_some_and(|&v| v != 0));
        }
        (ColumnEncoding::TinyInt, ColumnBuilderKind::UInt8(b)) => {
            b.append_value(decode_cd_tinyint(raw, column)?);
        }
        (ColumnEncoding::SmallInt, ColumnBuilderKind::Int16(b)) => {
            b.append_value(decode_cd_smallint(raw, column)?);
        }
        (ColumnEncoding::Int, ColumnBuilderKind::Int32(b)) => {
            b.append_value(decode_cd_int(raw, column)?);
        }
        (ColumnEncoding::BigInt, ColumnBuilderKind::Int64(b)) => {
            b.append_value(decode_cd_bigint(raw, column)?);
        }
        (ColumnEncoding::Real, ColumnBuilderKind::Float32(b)) => {
            b.append_value(decode_cd_real(raw, column)?);
        }
        (ColumnEncoding::Float, ColumnBuilderKind::Float64(b)) => {
            b.append_value(decode_cd_float(raw, column)?);
        }
        (
            ColumnEncoding::Decimal | ColumnEncoding::Numeric,
            ColumnBuilderKind::Decimal128 { builder: b, .. },
        ) => {
            b.append_value(decode_cd_decimal(raw, column, sql_type)?);
        }
        (ColumnEncoding::Money, ColumnBuilderKind::Decimal128 { builder: b, .. }) => {
            b.append_value(decode_cd_money(raw, column)?);
        }
        (ColumnEncoding::SmallMoney, ColumnBuilderKind::Decimal128 { builder: b, .. }) => {
            b.append_value(decode_cd_smallmoney(raw, column)?);
        }
        (ColumnEncoding::Char { fixed_len }, ColumnBuilderKind::Utf8(b)) => {
            let s = decode_cd_char_into(raw, fixed_len, scratch);
            b.append_value(s);
        }
        (ColumnEncoding::Varchar, ColumnBuilderKind::Utf8(b)) => {
            let s = decode_cd_char_into(raw, None, scratch);
            b.append_value(s);
        }
        (ColumnEncoding::NChar { fixed_char_len }, ColumnBuilderKind::Utf8(b)) => {
            let s = decode_cd_nchar_into(raw, fixed_char_len, scratch, column, sql_type)?;
            b.append_value(s);
        }
        (ColumnEncoding::NVarchar, ColumnBuilderKind::Utf8(b)) => {
            let s = decode_cd_nchar_into(raw, None, scratch, column, sql_type)?;
            b.append_value(s);
        }
        (ColumnEncoding::FixedBinary { fixed_len }, ColumnBuilderKind::FixedSizeBinary(b)) => {
            let padded = if let Some(target_len) = fixed_len {
                decode_cd_fixed_binary(raw, target_len, binary_scratch, column)?
            } else {
                raw
            };
            b.append_value(padded)
                .map_err(|e| BakError::Core(CoreError::arrow("cd_fixed_size_binary", &e)))?;
        }
        (
            ColumnEncoding::FixedBinary {
                fixed_len: Some(target_len),
            },
            ColumnBuilderKind::Binary(b),
        ) => {
            let padded = decode_cd_fixed_binary(raw, target_len, binary_scratch, column)?;
            b.append_value(padded);
        }
        (
            ColumnEncoding::FixedBinary { fixed_len: None } | ColumnEncoding::VarBinary,
            ColumnBuilderKind::Binary(b),
        ) => {
            b.append_value(raw);
        }
        (ColumnEncoding::UniqueIdentifier, ColumnBuilderKind::FixedSizeBinary(b)) => {
            let rfc = decode_cd_uniqueidentifier(raw, column)?;
            b.append_value(rfc)
                .map_err(|e| BakError::Core(CoreError::arrow("cd_uuid_fixed_size_binary", &e)))?;
        }
        (ColumnEncoding::Date, ColumnBuilderKind::Date32(b)) => {
            b.append_value(decode_cd_date(raw, column)?);
        }
        (ColumnEncoding::Time { scale }, ColumnBuilderKind::Time64Nanosecond(b)) => {
            b.append_value(decode_cd_time_ns(raw, scale, column)?);
        }
        (ColumnEncoding::DateTime, ColumnBuilderKind::TimestampMicrosecond(b)) => {
            b.append_value(decode_cd_datetime_us(raw, column)?);
        }
        (ColumnEncoding::SmallDateTime, ColumnBuilderKind::TimestampMicrosecond(b)) => {
            b.append_value(decode_cd_smalldatetime_us(raw, column)?);
        }
        (ColumnEncoding::DateTime2Us { scale }, ColumnBuilderKind::TimestampMicrosecond(b)) => {
            b.append_value(decode_cd_datetime2_us(raw, scale, column)?);
        }
        (ColumnEncoding::DateTime2Ns, ColumnBuilderKind::TimestampNanosecond(b)) => {
            b.append_value(decode_cd_datetime2_ns(raw, column)?);
        }
        _ => {
            return Err(BakError::Core(CoreError::bug(
                "mismatched SQL Server CD column encoding and Arrow builder variant",
            )));
        }
    }
    Ok(())
}

fn finish_column_array(builder: &mut ColumnBuilderKind) -> BakResult<(ArrayRef, usize)> {
    match builder {
        ColumnBuilderKind::Boolean(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::UInt8(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::Int16(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::Int32(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::Int64(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::Float32(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::Float64(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::Decimal128 {
            builder: b,
            precision,
            scale,
        } => {
            let arr = b
                .finish()
                .with_precision_and_scale(*precision, *scale)
                .map_err(|e| BakError::Core(CoreError::arrow("decimal128_finish", &e)))?;
            Ok((Arc::new(arr), 0))
        }
        ColumnBuilderKind::Utf8(b) => {
            let arr = b.finish();
            let data_bytes = arr.value_data().len();
            Ok((Arc::new(arr), data_bytes))
        }
        ColumnBuilderKind::Binary(b) => {
            let arr = b.finish();
            let data_bytes = arr.value_data().len();
            Ok((Arc::new(arr), data_bytes))
        }
        ColumnBuilderKind::FixedSizeBinary(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::Date32(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::Time64Nanosecond(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::TimestampMicrosecond(b) => Ok((Arc::new(b.finish()), 0)),
        ColumnBuilderKind::TimestampNanosecond(b) => Ok((Arc::new(b.finish()), 0)),
    }
}

#[cfg(test)]
mod tests {
    use arrow_array::cast::AsArray;
    use arrow_array::types::{
        Date32Type, Decimal128Type, Float32Type, Float64Type, Int16Type, Int32Type, Int64Type,
        Time64NanosecondType, TimestampMicrosecondType, TimestampNanosecondType, UInt8Type,
    };
    use arrow_schema::{DataType, Field, Schema, TimeUnit};

    use super::*;
    use crate::lob::{
        BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, DEFAULT_MAX_LOB_BYTES,
        LOB_CHILD_LINK_SIZE, LobAddress, LobPageStore, ROW_OVERFLOW_POINTER_SIZE,
    };
    use crate::page::PAGE_SIZE;
    use crate::page_compression::{CI_FLAG_HAS_DICTIONARY, CI_HEADER_SIZE, CI_TAG};
    use crate::record::parse_record;
    use crate::record_cd::{CD_FLAG_HAS_LONG_DATA, CD_TAG_PRIMARY};

    #[allow(clippy::too_many_arguments)]
    fn make_col(
        name: &str,
        column_id: i32,
        xtype: u8,
        sql_type: &str,
        logical_type: LogicalType,
        max_length: i16,
        leaf_offset: i16,
        leaf_null_bit: u16,
    ) -> PhysicalColumn {
        PhysicalColumn {
            name: name.to_owned(),
            column_id,
            system_type_id: xtype,
            sql_type: sql_type.to_owned(),
            logical_type,
            nullable: true,
            max_length,
            precision: 0,
            scale: 0,
            leaf_offset,
            leaf_null_bit,
            leaf_bit_position: 0,
            cd_ordinal: usize::from(leaf_null_bit.saturating_sub(1)),
        }
    }

    #[test]
    fn unselected_row_overflow_column_triggers_zero_lob_fetches_and_projected_resolves_it() {
        // Build a TextMix (m_type == 3) page (1:700) slot 0 containing a 20-byte varchar payload.
        let lob_payload = b"off-row-secret-notes";
        let mut lob_page = [0u8; PAGE_SIZE];
        lob_page[0] = 1;
        lob_page[1] = 3; // TextMix
        lob_page[22..24].copy_from_slice(&1u16.to_le_bytes());
        lob_page[32..36].copy_from_slice(&700i32.to_le_bytes());
        lob_page[36..38].copy_from_slice(&1i16.to_le_bytes());
        lob_page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + lob_payload.len()).expect("len");
        lob_page[96] = 0x08; // BlobFragment
        lob_page[98..100].copy_from_slice(&frag_len.to_le_bytes());
        lob_page[108..110].copy_from_slice(&3u16.to_le_bytes()); // BlobFragmentType::Data
        lob_page[110..110 + lob_payload.len()].copy_from_slice(lob_payload);

        let lob_store = LobPageStore::from_pages(&[&lob_page]).expect("lob store");

        // Build an uncompressed data record with 2 columns:
        //   col 1: id (int @ fixed offset 4) = 101
        //   col 2: notes (varchar @ var index 0, complex RowOverflowPointer -> (1:700 slot 0))
        let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
        ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
        ptr[12..16]
            .copy_from_slice(&(u32::try_from(lob_payload.len()).expect("u32")).to_le_bytes());
        ptr[16..20].copy_from_slice(&700i32.to_le_bytes());
        ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
        ptr[22..24].copy_from_slice(&0u16.to_le_bytes());

        let mut rec = Vec::new();
        rec.push(0x30); // Primary + NULL bitmap + variable columns
        rec.push(0x00);
        rec.extend_from_slice(&8u16.to_le_bytes()); // fixed_len = 8
        rec.extend_from_slice(&101i32.to_le_bytes());
        rec.extend_from_slice(&2u16.to_le_bytes()); // 2 cols in NULL bitmap
        rec.push(0x00); // neither NULL
        rec.extend_from_slice(&1u16.to_le_bytes()); // 1 variable col
        let var_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16");
        rec.extend_from_slice(&(var_end | 0x8000).to_le_bytes()); // complex flag set!
        rec.extend_from_slice(&ptr);

        let parsed = parse_record(&rec, 1, 100, 0).expect("parse record");

        let id_col = make_col("id", 1, 56, "int", LogicalType::Int32, 4, 4, 1);
        let notes_col = make_col("notes", 2, 167, "varchar", LogicalType::Utf8, 8000, -1, 2);

        // 1) Project ONLY `id` -> `notes` is unselected -> ZERO LOB fetches (ADR 0006)!
        let schema_id_only = Arc::new(Schema::new(vec![Field::new("id", DataType::Int32, true)]));
        let mut builder_id =
            ProjectedBatchBuilder::new(schema_id_only, std::slice::from_ref(&id_col)).expect("b");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        builder_id
            .append_record_with_lob_reserve(
                &parsed,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            )
            .expect("append id only");
        assert_eq!(
            lob_store.fetch_count(),
            0,
            "ADR 0006 violation: unselected row-overflow column triggered a LOB fetch!"
        );
        let batch_id = builder_id.finish_batch().expect("finish");
        assert_eq!(batch_id.column(0).as_primitive::<Int32Type>().value(0), 101);

        // 2) Project BOTH `id` and `notes` -> resolves row-overflow payload cleanly!
        let schema_both = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int32, true),
            Field::new("notes", DataType::Utf8, true),
        ]));
        let budget = ByteBudget::new(4096).expect("budget");
        let mut builder_both =
            ProjectedBatchBuilder::new(schema_both, &[id_col, notes_col]).expect("b2");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        builder_both
            .append_record_with_lob_reserve(
                &parsed,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                0,
            )
            .expect("append both");
        assert_eq!(lob_store.fetch_count(), 1);
        assert_eq!(budget.stats().in_use, 0);
        let batch_both = builder_both.finish_batch().expect("finish");
        assert_eq!(
            batch_both.column(1).as_string::<i32>().value(0),
            "off-row-secret-notes"
        );
    }

    fn build_text_mix_lob_page(page_id: i32, payload: &[u8]) -> [u8; PAGE_SIZE] {
        let mut lob_page = [0u8; PAGE_SIZE];
        lob_page[0] = 1;
        lob_page[1] = 3; // TextMix
        lob_page[22..24].copy_from_slice(&1u16.to_le_bytes());
        lob_page[32..36].copy_from_slice(&page_id.to_le_bytes());
        lob_page[36..38].copy_from_slice(&1i16.to_le_bytes());
        lob_page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("len");
        lob_page[96] = 0x08; // BlobFragment
        lob_page[98..100].copy_from_slice(&frag_len.to_le_bytes());
        lob_page[108..110].copy_from_slice(&3u16.to_le_bytes()); // BlobFragmentType::Data
        lob_page[110..110 + payload.len()].copy_from_slice(payload);
        lob_page
    }

    fn build_row_overflow_ptr(page_id: i32, payload_len: usize) -> [u8; ROW_OVERFLOW_POINTER_SIZE] {
        let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
        ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
        ptr[12..16].copy_from_slice(&(u32::try_from(payload_len).expect("u32")).to_le_bytes());
        ptr[16..20].copy_from_slice(&page_id.to_le_bytes());
        ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
        ptr[22..24].copy_from_slice(&0u16.to_le_bytes());
        ptr
    }

    fn craft_cd_record_with_flags(
        nibbles: &[u8],
        short_data: &[u8],
        long_entries: &[(&[u8], bool)],
    ) -> Vec<u8> {
        let mut rec = Vec::new();
        let has_long = !long_entries.is_empty();
        rec.push(if has_long {
            crate::record_cd::CD_TAG_PRIMARY | crate::record_cd::CD_FLAG_HAS_LONG_DATA
        } else {
            crate::record_cd::CD_TAG_PRIMARY
        });
        rec.push(u8::try_from(nibbles.len()).expect("col count fits u8"));

        let mut packed = vec![0u8; nibbles.len().div_ceil(2)];
        for (i, &n) in nibbles.iter().enumerate() {
            if i % 2 == 0 {
                packed[i / 2] |= n & 0x0f;
            } else {
                packed[i / 2] |= (n & 0x0f) << 4;
            }
        }
        rec.extend_from_slice(&packed);
        rec.extend_from_slice(short_data);

        if has_long {
            let lcnt = u16::try_from(long_entries.len()).expect("u16");
            rec.extend_from_slice(&lcnt.to_le_bytes());
            let mut cursor = rec.len() + long_entries.len() * 2;
            for &(entry, is_complex) in long_entries {
                cursor += entry.len();
                let mut end = u16::try_from(cursor).expect("u16");
                if is_complex {
                    end |= 0x8000;
                }
                rec.extend_from_slice(&end.to_le_bytes());
            }
            for &(entry, _) in long_entries {
                rec.extend_from_slice(entry);
            }
        }
        rec
    }

    fn cd_test_columns_and_schema() -> (Vec<PhysicalColumn>, SchemaRef, [bool; 6]) {
        let cols = vec![
            make_col("null_col", 1, 56, "int", LogicalType::Int32, 4, 4, 1),
            make_col("flag", 2, 104, "bit", LogicalType::Boolean, 1, 8, 2),
            make_col("zero_int", 3, 56, "int", LogicalType::Int32, 4, 9, 3),
            make_col("short_txt", 4, 167, "varchar", LogicalType::Utf8, 32, -1, 4),
            make_col("long_txt", 5, 167, "varchar", LogicalType::Utf8, 64, -2, 5),
            make_col("lob_txt", 6, 167, "varchar", LogicalType::Utf8, 8000, -3, 6),
        ];
        let schema = Arc::new(Schema::new(vec![
            Field::new("null_col", DataType::Int32, true),
            Field::new("flag", DataType::Boolean, true),
            Field::new("zero_int", DataType::Int32, true),
            Field::new("short_txt", DataType::Utf8, true),
            Field::new("long_txt", DataType::Utf8, true),
            Field::new("lob_txt", DataType::Utf8, true),
        ]));
        let bit_mask = [false, true, false, false, false, false];
        (cols, schema, bit_mask)
    }

    #[test]
    fn row_cd_decodes_all_slot_kinds_and_tracks_row_bytes() {
        let lob_payload = b"synthetic-off-row-payload";
        let lob_page = build_text_mix_lob_page(710, lob_payload);
        let lob_store = LobPageStore::from_pages(&[&lob_page]).expect("lob store");
        let lob_ptr = build_row_overflow_ptr(710, lob_payload.len());

        let (cols, schema, bit_mask) = cd_test_columns_and_schema();
        let short_txt = b"hi";
        let long_txt = b"inline-long-text";

        let row_cd_bytes = craft_cd_record_with_flags(
            &[0x0, 0x2, 0x1, 0x3, 0xa, 0xa],
            short_txt,
            &[(long_txt, false), (&lob_ptr, true)],
        );
        let mut cd_scratch = CdRecordScratch::new();
        let row_cd =
            parse_cd_record_into(&row_cd_bytes, &bit_mask, 1, 101, 0, None, &mut cd_scratch)
                .expect("parse row cd");
        let budget = ByteBudget::new(4096).expect("budget");

        let mut row_builder = ProjectedBatchBuilder::new(schema, &cols).expect("b");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        row_builder
            .append_cd_record_ref_with_lob_reserve(
                row_cd,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                0,
            )
            .expect("append row cd");

        let expected_row_bytes =
            1 + 1 + (short_txt.len() + 8) + (long_txt.len() + 8) + (lob_payload.len() + 8);
        assert_eq!(row_builder.row_count(), 1);
        assert_eq!(row_builder.estimated_bytes(), expected_row_bytes);
        assert_eq!(budget.stats().in_use, 0);

        let row_batch = row_builder.finish_batch().expect("finish row batch");
        assert!(row_batch.column(0).is_null(0));
        assert!(row_batch.column(1).as_boolean().value(0));
        assert_eq!(row_batch.column(2).as_primitive::<Int32Type>().value(0), 0);
        assert_eq!(row_batch.column(3).as_string::<i32>().value(0), "hi");
        assert_eq!(
            row_batch.column(4).as_string::<i32>().value(0),
            "inline-long-text"
        );
        assert_eq!(
            row_batch.column(5).as_string::<i32>().value(0),
            "synthetic-off-row-payload"
        );
    }

    #[test]
    fn page_cd_decodes_all_slot_kinds_and_tracks_row_bytes() {
        let lob_payload = b"synthetic-off-row-payload";
        let lob_page = build_text_mix_lob_page(711, lob_payload);
        let lob_store = LobPageStore::from_pages(&[&lob_page]).expect("lob store");
        let lob_ptr = build_row_overflow_ptr(711, lob_payload.len());

        let (cols, schema, bit_mask) = cd_test_columns_and_schema();
        let dict_entry = b"dict-expanded";
        let long_txt = b"inline-long-text";

        let ci_bytes =
            crate::page_compression::build_ci_bytes(None, &[dict_entry], 1).expect("ci bytes");
        let mut anchor_scratch = CdRecordScratch::new();
        let ci = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_bytes,
            &bit_mask,
            1,
            102,
            None,
            &mut anchor_scratch,
        )
        .expect("parse ci");
        let dict_sym = [0x80u8]; // PAGE_SYM_COMPACT_DICT_BIT | index 0

        let page_cd_bytes = craft_cd_record_with_flags(
            &[0x0, 0x2, 0x1, 0xb, 0xa, 0xa],
            &[],
            &[(&dict_sym, false), (long_txt, false), (&lob_ptr, true)],
        );
        let mut row_scratch = CdRecordScratch::new();
        let page_cd =
            parse_cd_record_page_into(&page_cd_bytes, &bit_mask, 1, 102, 1, None, &mut row_scratch)
                .expect("parse page cd");
        let budget = ByteBudget::new(4096).expect("budget");

        let mut page_builder = ProjectedBatchBuilder::new(schema, &cols).expect("pb");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        page_builder
            .append_page_cd_record_ref_with_lob_reserve(
                page_cd,
                ci,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                0,
            )
            .expect("append page cd");

        let expected_page_bytes =
            1 + 1 + (dict_entry.len() + 8) + (long_txt.len() + 8) + (lob_payload.len() + 8);
        assert_eq!(page_builder.row_count(), 1);
        assert_eq!(page_builder.estimated_bytes(), expected_page_bytes);
        assert_eq!(budget.stats().in_use, 0);

        let page_batch = page_builder.finish_batch().expect("finish page batch");
        assert!(page_batch.column(0).is_null(0));
        assert!(page_batch.column(1).as_boolean().value(0));
        assert_eq!(page_batch.column(2).as_primitive::<Int32Type>().value(0), 0);
        assert_eq!(
            page_batch.column(3).as_string::<i32>().value(0),
            "dict-expanded"
        );
        assert_eq!(
            page_batch.column(4).as_string::<i32>().value(0),
            "inline-long-text"
        );
        assert_eq!(
            page_batch.column(5).as_string::<i32>().value(0),
            "synthetic-off-row-payload"
        );
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn row_cd_preserves_exact_error_details() {
        let int_col = make_col("id", 1, 56, "int", LogicalType::Int32, 4, 4, 1);
        let bit_col = make_col("flag", 1, 104, "bit", LogicalType::Boolean, 1, 4, 1);
        let txt_col = make_col("notes", 1, 167, "varchar", LogicalType::Utf8, 8000, -1, 1);

        let int_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int32, true)]));
        let bit_schema = Arc::new(Schema::new(vec![Field::new(
            "flag",
            DataType::Boolean,
            true,
        )]));
        let txt_schema = Arc::new(Schema::new(vec![Field::new("notes", DataType::Utf8, true)]));

        let mut cd_scratch = CdRecordScratch::new();

        // 1) Bit value encountered for non-bit Arrow builder.
        let bit_rec_bytes = craft_cd_record_with_flags(&[0x2], &[], &[]);
        let bit_rec =
            parse_cd_record_into(&bit_rec_bytes, &[true], 1, 200, 0, None, &mut cd_scratch)
                .expect("parse");
        let mut b = ProjectedBatchBuilder::new(int_schema, &[int_col]).expect("b");
        assert!(matches!(
            b.append_cd_record_ref_with_lob_reserve(bit_rec, None, DEFAULT_MAX_LOB_BYTES, None, 0,),
            Err(BakError::InvalidValue {
                detail: "CD bit value encountered for non-bit Arrow builder",
                ..
            })
        ));

        // 2) Long column on Bit column must fail even when is_complex == false.
        let long_inline_bytes = craft_cd_record_with_flags(&[0xa], &[], &[(b"\x01", false)]);
        let long_inline_rec = parse_cd_record_into(
            &long_inline_bytes,
            &[true],
            1,
            201,
            0,
            None,
            &mut cd_scratch,
        )
        .expect("parse");
        let mut b_bit =
            ProjectedBatchBuilder::new(Arc::clone(&bit_schema), std::slice::from_ref(&bit_col))
                .expect("b_bit");
        assert!(matches!(
            b_bit.append_cd_record_ref_with_lob_reserve(
                long_inline_rec,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::InvalidValue {
                detail: "CD long column is invalid for bit column",
                ..
            })
        ));

        // 3) Complex long column on Bit column.
        let lob_ptr = build_row_overflow_ptr(720, 12);
        let complex_bytes = craft_cd_record_with_flags(&[0xa], &[], &[(&lob_ptr, true)]);
        let complex_rec_bit =
            parse_cd_record_into(&complex_bytes, &[true], 1, 202, 0, None, &mut cd_scratch)
                .expect("parse");
        let mut b_bit_complex = ProjectedBatchBuilder::new(bit_schema, &[bit_col]).expect("b");
        assert!(matches!(
            b_bit_complex.append_cd_record_ref_with_lob_reserve(
                complex_rec_bit,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::InvalidValue {
                detail: "CD long column is invalid for bit column",
                ..
            })
        ));

        // 4) Complex column without LobPageStore.
        let complex_rec_txt =
            parse_cd_record_into(&complex_bytes, &[false], 1, 203, 0, None, &mut cd_scratch)
                .expect("parse");
        let mut b_txt =
            ProjectedBatchBuilder::new(Arc::clone(&txt_schema), std::slice::from_ref(&txt_col))
                .expect("b_txt");
        assert!(matches!(
            b_txt.append_cd_record_ref_with_lob_reserve(
                complex_rec_txt,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::UnsupportedFeature {
                detail: "complex CD row-overflow/LOB column encountered without LobPageStore",
            })
        ));

        // 5) PageSymbol (0xB) without PAGE CI context.
        let sym_bytes = craft_cd_record_with_flags(&[0xb], &[], &[(&[0x80u8], false)]);
        let sym_rec =
            parse_cd_record_page_into(&sym_bytes, &[false], 1, 204, 0, None, &mut cd_scratch)
                .expect("parse");
        let mut b_sym = ProjectedBatchBuilder::new(txt_schema, &[txt_col]).expect("b_sym");
        assert!(matches!(
            b_sym.append_cd_record_ref_with_lob_reserve(
                sym_rec,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::UnsupportedFeature {
                detail: "PAGE compression dictionary symbols (CD 0xB) require PAGE CI context",
            })
        ));
    }

    #[test]
    fn page_cd_preserves_exact_error_details() {
        let int_col = make_col("id", 1, 56, "int", LogicalType::Int32, 4, 4, 1);
        let bit_col = make_col("flag", 1, 104, "bit", LogicalType::Boolean, 1, 4, 1);
        let txt_col = make_col("notes", 1, 167, "varchar", LogicalType::Utf8, 8000, -1, 1);

        let int_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int32, true)]));
        let bit_schema = Arc::new(Schema::new(vec![Field::new(
            "flag",
            DataType::Boolean,
            true,
        )]));
        let txt_schema = Arc::new(Schema::new(vec![Field::new("notes", DataType::Utf8, true)]));

        let ci_bytes =
            crate::page_compression::build_ci_bytes(None, &[b"D0"], 1).expect("ci bytes");
        let mut anchor_non_bit_scratch = CdRecordScratch::new();
        let ci_non_bit = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_bytes,
            &[false],
            1,
            200,
            None,
            &mut anchor_non_bit_scratch,
        )
        .expect("ci");
        let mut anchor_bit_scratch = CdRecordScratch::new();
        let ci_bit = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_bytes,
            &[true],
            1,
            200,
            None,
            &mut anchor_bit_scratch,
        )
        .expect("ci");
        let mut row_scratch = CdRecordScratch::new();

        // 1) Bit value encountered for non-bit Arrow builder.
        let bit_rec_bytes = craft_cd_record_with_flags(&[0x2], &[], &[]);
        let bit_rec =
            parse_cd_record_into(&bit_rec_bytes, &[true], 1, 200, 0, None, &mut row_scratch)
                .expect("parse");
        let mut pb = ProjectedBatchBuilder::new(int_schema, &[int_col]).expect("pb");
        assert!(matches!(
            pb.append_page_cd_record_ref_with_lob_reserve(
                bit_rec,
                ci_bit,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::InvalidValue {
                detail: "PAGE CD bit value encountered for non-bit Arrow builder",
                ..
            })
        ));

        // 2) Complex column on Bit column.
        let lob_ptr = build_row_overflow_ptr(720, 12);
        let complex_bytes = craft_cd_record_with_flags(&[0xa], &[], &[(&lob_ptr, true)]);
        let complex_rec_bit =
            parse_cd_record_into(&complex_bytes, &[true], 1, 202, 0, None, &mut row_scratch)
                .expect("parse");
        let mut pb_bit_complex = ProjectedBatchBuilder::new(bit_schema, &[bit_col]).expect("pb");
        assert!(matches!(
            pb_bit_complex.append_page_cd_record_ref_with_lob_reserve(
                complex_rec_bit,
                ci_bit,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::InvalidValue {
                detail: "PAGE CD complex column is invalid for bit column",
                ..
            })
        ));

        // 3) Complex column without LobPageStore.
        let complex_rec_txt =
            parse_cd_record_into(&complex_bytes, &[false], 1, 203, 0, None, &mut row_scratch)
                .expect("parse");
        let mut pb_txt = ProjectedBatchBuilder::new(txt_schema, &[txt_col]).expect("pb_txt");
        assert!(matches!(
            pb_txt.append_page_cd_record_ref_with_lob_reserve(
                complex_rec_txt,
                ci_non_bit,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::UnsupportedFeature {
                detail: "complex PAGE CD row-overflow/LOB column encountered without LobPageStore",
            })
        ));
    }

    #[allow(clippy::too_many_arguments)]
    fn make_col_full(
        name: &str,
        column_id: i32,
        system_type_id: u8,
        sql_type: &str,
        logical_type: LogicalType,
        max_length: i16,
        scale: u8,
        leaf_offset: i16,
        leaf_null_bit: u16,
        leaf_bit_position: u8,
        cd_ordinal: usize,
    ) -> PhysicalColumn {
        PhysicalColumn {
            name: name.to_owned(),
            column_id,
            system_type_id,
            sql_type: sql_type.to_owned(),
            logical_type,
            nullable: true,
            max_length,
            precision: 18,
            scale,
            leaf_offset,
            leaf_null_bit,
            leaf_bit_position,
            cd_ordinal,
        }
    }

    /// Build a synthetic `CD` (`ROW`-compressed) record with the given descriptor nibbles,
    /// short-region bytes, and optional long-region column entries `(payload, is_complex)`.
    fn build_cd_record(
        extra_flags: u8,
        descriptors: &[u8],
        short_region: &[u8],
        long_entries: &[(&[u8], bool)],
    ) -> Vec<u8> {
        let mut rec = Vec::new();
        let header_byte = CD_TAG_PRIMARY
            | extra_flags
            | if long_entries.is_empty() {
                0
            } else {
                CD_FLAG_HAS_LONG_DATA
            };
        rec.push(header_byte);

        let col_count = descriptors.len();
        if col_count < 0x80 {
            rec.push(u8::try_from(col_count).expect("col_count < 128"));
        } else {
            let hi = u8::try_from((col_count >> 8) & 0x7F).expect("hi") | 0x80;
            let lo = u8::try_from(col_count & 0xFF).expect("lo");
            rec.push(hi);
            rec.push(lo);
        }

        let mut i = 0;
        while i < descriptors.len() {
            let lo = descriptors[i] & 0x0F;
            let hi = if i + 1 < descriptors.len() {
                descriptors[i + 1] & 0x0F
            } else {
                0
            };
            rec.push(lo | (hi << 4));
            i += 2;
        }

        rec.extend_from_slice(short_region);

        if !long_entries.is_empty() {
            rec.extend_from_slice(
                &u16::try_from(long_entries.len())
                    .expect("u16")
                    .to_le_bytes(),
            );
            let data_start = rec.len() + long_entries.len() * 2;
            let mut cursor = data_start;
            for (payload, is_complex) in long_entries {
                cursor += payload.len();
                let mut end_u16 = u16::try_from(cursor).expect("end u16");
                if *is_complex {
                    end_u16 |= 0x8000;
                }
                rec.extend_from_slice(&end_u16.to_le_bytes());
            }
            for (payload, _) in long_entries {
                rec.extend_from_slice(payload);
            }
        }

        rec
    }

    /// Build a valid CI byte slice carrying an empty dictionary.
    fn build_empty_dict_ci() -> Vec<u8> {
        let dict_bytes = 0u16.to_le_bytes();
        let total_len = CI_HEADER_SIZE + dict_bytes.len();
        let mut ci = vec![0u8; total_len];
        ci[0] = CI_TAG | CI_FLAG_HAS_DICTIONARY;
        ci[1..3].copy_from_slice(&u16::try_from(total_len).expect("u16").to_le_bytes());
        ci[9..11].copy_from_slice(&u16::try_from(CI_HEADER_SIZE).expect("u16").to_le_bytes());
        ci[11..13].copy_from_slice(&u16::try_from(dict_bytes.len()).expect("u16").to_le_bytes());
        ci[CI_HEADER_SIZE..].copy_from_slice(&dict_bytes);
        ci
    }

    /// Build an 8 KiB `TextMix` page with a single `BlobFragmentType::Data` payload at `(file_id:page_id slot 0)`
    /// and return `(page, row_overflow_pointer)`.
    fn build_lob_page_and_pointer(
        file_id: i16,
        page_id: i32,
        payload: &[u8],
    ) -> ([u8; PAGE_SIZE], [u8; ROW_OVERFLOW_POINTER_SIZE]) {
        let mut lob_page = [0u8; PAGE_SIZE];
        lob_page[0] = 1;
        lob_page[1] = 3; // TextMix
        lob_page[22..24].copy_from_slice(&1u16.to_le_bytes());
        lob_page[32..36].copy_from_slice(&page_id.to_le_bytes());
        lob_page[36..38].copy_from_slice(&file_id.to_le_bytes());
        lob_page[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
        let frag_len = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("frag_len");
        lob_page[96] = 0x08;
        lob_page[98..100].copy_from_slice(&frag_len.to_le_bytes());
        lob_page[108..110].copy_from_slice(&3u16.to_le_bytes()); // Data
        lob_page[110..110 + payload.len()].copy_from_slice(payload);

        let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
        ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
        ptr[12..16].copy_from_slice(&u32::try_from(payload.len()).expect("u32").to_le_bytes());
        ptr[16..20].copy_from_slice(&page_id.to_le_bytes());
        ptr[20..22].copy_from_slice(&file_id.to_le_bytes());
        ptr[22..24].copy_from_slice(&0u16.to_le_bytes());

        (lob_page, ptr)
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn arrow_builder_decodes_all_24_types_uncompressed_and_null_row() {
        let cols = vec![
            make_col_full(
                "c_bit",
                1,
                104,
                "bit",
                LogicalType::Boolean,
                1,
                0,
                4,
                1,
                0,
                0,
            ),
            make_col_full(
                "c_tiny",
                2,
                48,
                "tinyint",
                LogicalType::UInt8,
                1,
                0,
                5,
                2,
                0,
                1,
            ),
            make_col_full(
                "c_small",
                3,
                52,
                "smallint",
                LogicalType::Int16,
                2,
                0,
                6,
                3,
                0,
                2,
            ),
            make_col_full("c_int", 4, 56, "int", LogicalType::Int32, 4, 0, 8, 4, 0, 3),
            make_col_full(
                "c_big",
                5,
                127,
                "bigint",
                LogicalType::Int64,
                8,
                0,
                12,
                5,
                0,
                4,
            ),
            make_col_full(
                "c_real",
                6,
                59,
                "real",
                LogicalType::Float32,
                4,
                0,
                20,
                6,
                0,
                5,
            ),
            make_col_full(
                "c_float",
                7,
                62,
                "float",
                LogicalType::Float64,
                8,
                0,
                24,
                7,
                0,
                6,
            ),
            make_col_full(
                "c_dec",
                8,
                106,
                "decimal",
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                9,
                2,
                32,
                8,
                0,
                7,
            ),
            make_col_full(
                "c_num",
                9,
                108,
                "numeric",
                LogicalType::Decimal {
                    precision: 9,
                    scale: 2,
                },
                5,
                2,
                41,
                9,
                0,
                8,
            ),
            make_col_full(
                "c_money",
                10,
                60,
                "money",
                LogicalType::Decimal {
                    precision: 19,
                    scale: 4,
                },
                8,
                4,
                46,
                10,
                0,
                9,
            ),
            make_col_full(
                "c_smoney",
                11,
                122,
                "smallmoney",
                LogicalType::Decimal {
                    precision: 10,
                    scale: 4,
                },
                4,
                4,
                54,
                11,
                0,
                10,
            ),
            make_col_full(
                "c_char",
                12,
                175,
                "char",
                LogicalType::Utf8,
                4,
                0,
                58,
                12,
                0,
                11,
            ),
            make_col_full(
                "c_nchar",
                13,
                239,
                "nchar",
                LogicalType::Utf8,
                4,
                0,
                62,
                13,
                0,
                12,
            ),
            make_col_full(
                "c_fbin",
                14,
                173,
                "binary",
                LogicalType::FixedSizeBinary(3),
                3,
                0,
                66,
                14,
                0,
                13,
            ),
            make_col_full(
                "c_bin",
                15,
                173,
                "binary",
                LogicalType::Binary,
                2,
                0,
                69,
                15,
                0,
                14,
            ),
            make_col_full(
                "c_uuid",
                16,
                36,
                "uniqueidentifier",
                LogicalType::Uuid,
                16,
                0,
                71,
                16,
                0,
                15,
            ),
            make_col_full(
                "c_date",
                17,
                40,
                "date",
                LogicalType::Date32,
                3,
                0,
                87,
                17,
                0,
                16,
            ),
            make_col_full(
                "c_time",
                18,
                41,
                "time",
                LogicalType::Time64Nanosecond,
                4,
                3,
                90,
                18,
                0,
                17,
            ),
            make_col_full(
                "c_dt",
                19,
                61,
                "datetime",
                LogicalType::TimestampMicrosecond,
                8,
                0,
                94,
                19,
                0,
                18,
            ),
            make_col_full(
                "c_sdt",
                20,
                58,
                "smalldatetime",
                LogicalType::TimestampMicrosecond,
                4,
                0,
                102,
                20,
                0,
                19,
            ),
            make_col_full(
                "c_dt2_us",
                21,
                42,
                "datetime2",
                LogicalType::TimestampMicrosecond,
                8,
                6,
                106,
                21,
                0,
                20,
            ),
            make_col_full(
                "c_dt2_ns",
                22,
                42,
                "datetime2",
                LogicalType::TimestampNanosecond,
                8,
                7,
                114,
                22,
                0,
                21,
            ),
            make_col_full(
                "c_vchar",
                23,
                167,
                "varchar",
                LogicalType::Utf8,
                100,
                0,
                -1,
                23,
                0,
                22,
            ),
            make_col_full(
                "c_nvchar",
                24,
                231,
                "nvarchar",
                LogicalType::Utf8,
                100,
                0,
                -2,
                24,
                0,
                23,
            ),
            make_col_full(
                "c_vbin",
                25,
                165,
                "varbinary",
                LogicalType::Binary,
                100,
                0,
                -3,
                25,
                0,
                24,
            ),
        ];

        let schema = Arc::new(Schema::new(vec![
            Field::new("c_bit", DataType::Boolean, true),
            Field::new("c_tiny", DataType::UInt8, true),
            Field::new("c_small", DataType::Int16, true),
            Field::new("c_int", DataType::Int32, true),
            Field::new("c_big", DataType::Int64, true),
            Field::new("c_real", DataType::Float32, true),
            Field::new("c_float", DataType::Float64, true),
            Field::new("c_dec", DataType::Decimal128(18, 2), true),
            Field::new("c_num", DataType::Decimal128(9, 2), true),
            Field::new("c_money", DataType::Decimal128(19, 4), true),
            Field::new("c_smoney", DataType::Decimal128(10, 4), true),
            Field::new("c_char", DataType::Utf8, true),
            Field::new("c_nchar", DataType::Utf8, true),
            Field::new("c_fbin", DataType::FixedSizeBinary(3), true),
            Field::new("c_bin", DataType::Binary, true),
            Field::new("c_uuid", DataType::FixedSizeBinary(16), true),
            Field::new("c_date", DataType::Date32, true),
            Field::new("c_time", DataType::Time64(TimeUnit::Nanosecond), true),
            Field::new(
                "c_dt",
                DataType::Timestamp(TimeUnit::Microsecond, None),
                true,
            ),
            Field::new(
                "c_sdt",
                DataType::Timestamp(TimeUnit::Microsecond, None),
                true,
            ),
            Field::new(
                "c_dt2_us",
                DataType::Timestamp(TimeUnit::Microsecond, None),
                true,
            ),
            Field::new(
                "c_dt2_ns",
                DataType::Timestamp(TimeUnit::Nanosecond, None),
                true,
            ),
            Field::new("c_vchar", DataType::Utf8, true),
            Field::new("c_nvchar", DataType::Utf8, true),
            Field::new("c_vbin", DataType::Binary, true),
        ]));

        let mut rec = vec![0u8; 122];
        rec[0] = 0x30;
        rec[2..4].copy_from_slice(&122u16.to_le_bytes());
        rec[4] = 0x01;
        rec[5] = 77;
        rec[6..8].copy_from_slice(&(-321i16).to_le_bytes());
        rec[8..12].copy_from_slice(&42_000i32.to_le_bytes());
        rec[12..20].copy_from_slice(&9_000_000_000i64.to_le_bytes());
        rec[20..24].copy_from_slice(&1.25f32.to_le_bytes());
        rec[24..32].copy_from_slice(&(-9.5f64).to_le_bytes());
        rec[32] = 1;
        rec[33..41].copy_from_slice(&12_345u64.to_le_bytes());
        rec[41] = 0;
        rec[42..46].copy_from_slice(&500u32.to_le_bytes());
        rec[46..54].copy_from_slice(&100_000i64.to_le_bytes());
        rec[54..58].copy_from_slice(&(-25_000i32).to_le_bytes());
        rec[58..62].copy_from_slice(b"AB  ");
        rec[62..66].copy_from_slice(&[b'X', 0, b' ', 0]);
        rec[66..69].copy_from_slice(&[0xDE, 0xAD, 0xBE]);
        rec[69..71].copy_from_slice(&[0xCA, 0xFE]);
        rec[71..87].copy_from_slice(&[
            0x04, 0x03, 0x02, 0x01, 0x06, 0x05, 0x08, 0x07, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E,
            0x0F, 0x10,
        ]);
        rec[87..90].copy_from_slice(&719_162u32.to_le_bytes()[..3]);
        rec[90..94].copy_from_slice(&2_000u32.to_le_bytes());
        rec[94..98].copy_from_slice(&300i32.to_le_bytes());
        rec[98..102].copy_from_slice(&25_567i32.to_le_bytes());
        rec[102..104].copy_from_slice(&5u16.to_le_bytes());
        rec[104..106].copy_from_slice(&25_567u16.to_le_bytes());
        rec[106..111].copy_from_slice(&500u64.to_le_bytes()[..5]);
        rec[111..114].copy_from_slice(&719_162u32.to_le_bytes()[..3]);
        rec[114..119].copy_from_slice(&7u64.to_le_bytes()[..5]);
        rec[119..122].copy_from_slice(&719_162u32.to_le_bytes()[..3]);

        rec.extend_from_slice(&25u16.to_le_bytes());
        rec.extend_from_slice(&[0x00, 0x00, 0x00, 0x00]);
        let v1 = b"hi";
        let v2: Vec<u8> = "ok".encode_utf16().flat_map(u16::to_le_bytes).collect();
        let v3 = [1u8, 2, 3, 4];
        rec.extend_from_slice(&3u16.to_le_bytes());
        let data_start = rec.len() + 6;
        let e1 = u16::try_from(data_start + v1.len()).expect("e1");
        let e2 = u16::try_from(usize::from(e1) + v2.len()).expect("e2");
        let e3 = u16::try_from(usize::from(e2) + v3.len()).expect("e3");
        rec.extend_from_slice(&e1.to_le_bytes());
        rec.extend_from_slice(&e2.to_le_bytes());
        rec.extend_from_slice(&e3.to_le_bytes());
        rec.extend_from_slice(v1);
        rec.extend_from_slice(&v2);
        rec.extend_from_slice(&v3);

        let mut null_rec = vec![0u8; 122];
        null_rec[0] = 0x10;
        null_rec[2..4].copy_from_slice(&122u16.to_le_bytes());
        null_rec.extend_from_slice(&25u16.to_le_bytes());
        null_rec.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF]);

        let mut builder = ProjectedBatchBuilder::new(Arc::clone(&schema), &cols).expect("builder");
        assert_eq!(builder.row_count(), 0);
        assert_eq!(builder.estimated_bytes(), 0);

        let parsed1 = parse_record(&rec, 1, 10, 0).expect("parse1");
        let parsed2 = parse_record(&null_rec, 1, 10, 1).expect("parse2");
        builder
            .append_record_with_lob_reserve(&parsed1, None, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect("append1");
        builder
            .append_record_with_lob_reserve(&parsed2, None, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect("append2");
        assert_eq!(builder.row_count(), 2);
        assert!(builder.estimated_bytes() > 0);

        let batch = builder.finish_batch().expect("finish");
        assert_eq!(builder.row_count(), 0);
        assert_eq!(builder.estimated_bytes(), 0);
        assert_eq!(batch.num_rows(), 2);
        assert!(batch.column(0).as_boolean().value(0));
        assert_eq!(batch.column(1).as_primitive::<UInt8Type>().value(0), 77);
        assert_eq!(batch.column(2).as_primitive::<Int16Type>().value(0), -321);
        assert_eq!(batch.column(3).as_primitive::<Int32Type>().value(0), 42_000);
        assert_eq!(
            batch.column(4).as_primitive::<Int64Type>().value(0),
            9_000_000_000
        );
        assert!(
            (batch.column(5).as_primitive::<Float32Type>().value(0) - 1.25).abs() < f32::EPSILON
        );
        assert!(
            (batch.column(6).as_primitive::<Float64Type>().value(0) + 9.5).abs() < f64::EPSILON
        );
        assert_eq!(
            batch.column(7).as_primitive::<Decimal128Type>().value(0),
            12_345
        );
        assert_eq!(
            batch.column(8).as_primitive::<Decimal128Type>().value(0),
            -500
        );
        assert_eq!(
            batch.column(9).as_primitive::<Decimal128Type>().value(0),
            100_000
        );
        assert_eq!(
            batch.column(10).as_primitive::<Decimal128Type>().value(0),
            -25_000
        );
        assert_eq!(batch.column(11).as_string::<i32>().value(0), "AB  ");
        assert_eq!(batch.column(12).as_string::<i32>().value(0), "X ");
        assert_eq!(
            batch.column(13).as_fixed_size_binary().value(0),
            &[0xDE, 0xAD, 0xBE]
        );
        assert_eq!(batch.column(14).as_binary::<i32>().value(0), &[0xCA, 0xFE]);
        assert_eq!(
            batch.column(15).as_fixed_size_binary().value(0)[0..4],
            [1, 2, 3, 4]
        );
        assert_eq!(batch.column(16).as_primitive::<Date32Type>().value(0), 0);
        assert_eq!(
            batch
                .column(17)
                .as_primitive::<Time64NanosecondType>()
                .value(0),
            2_000_000_000
        );
        assert_eq!(
            batch
                .column(18)
                .as_primitive::<TimestampMicrosecondType>()
                .value(0),
            1_000_000
        );
        assert_eq!(
            batch
                .column(19)
                .as_primitive::<TimestampMicrosecondType>()
                .value(0),
            5 * 60_000_000
        );
        assert_eq!(
            batch
                .column(20)
                .as_primitive::<TimestampMicrosecondType>()
                .value(0),
            500
        );
        assert_eq!(
            batch
                .column(21)
                .as_primitive::<TimestampNanosecondType>()
                .value(0),
            700
        );
        assert_eq!(batch.column(22).as_string::<i32>().value(0), "hi");
        assert_eq!(batch.column(23).as_string::<i32>().value(0), "ok");
        assert_eq!(batch.column(24).as_binary::<i32>().value(0), &[1, 2, 3, 4]);

        for c in 0..25 {
            assert!(
                batch.column(c).is_null(1),
                "col {c} should be null on row 1"
            );
        }
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn arrow_builder_decodes_all_24_types_in_cd_and_page_cd_modes() {
        let cols = vec![
            make_col_full(
                "c_bit",
                1,
                104,
                "bit",
                LogicalType::Boolean,
                1,
                0,
                4,
                1,
                0,
                0,
            ),
            make_col_full(
                "c_bit_short",
                2,
                104,
                "bit",
                LogicalType::Boolean,
                1,
                0,
                5,
                2,
                0,
                1,
            ),
            make_col_full(
                "c_tiny",
                3,
                48,
                "tinyint",
                LogicalType::UInt8,
                1,
                0,
                6,
                3,
                0,
                2,
            ),
            make_col_full(
                "c_small",
                4,
                52,
                "smallint",
                LogicalType::Int16,
                2,
                0,
                7,
                4,
                0,
                3,
            ),
            make_col_full("c_int", 5, 56, "int", LogicalType::Int32, 4, 0, 9, 5, 0, 4),
            make_col_full(
                "c_big",
                6,
                127,
                "bigint",
                LogicalType::Int64,
                8,
                0,
                13,
                6,
                0,
                5,
            ),
            make_col_full(
                "c_real",
                7,
                59,
                "real",
                LogicalType::Float32,
                4,
                0,
                21,
                7,
                0,
                6,
            ),
            make_col_full(
                "c_float",
                8,
                62,
                "float",
                LogicalType::Float64,
                8,
                0,
                25,
                8,
                0,
                7,
            ),
            make_col_full(
                "c_dec",
                9,
                106,
                "decimal",
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                9,
                2,
                33,
                9,
                0,
                8,
            ),
            make_col_full(
                "c_money",
                10,
                60,
                "money",
                LogicalType::Decimal {
                    precision: 19,
                    scale: 4,
                },
                8,
                4,
                42,
                10,
                0,
                9,
            ),
            make_col_full(
                "c_smoney",
                11,
                122,
                "smallmoney",
                LogicalType::Decimal {
                    precision: 10,
                    scale: 4,
                },
                4,
                4,
                50,
                11,
                0,
                10,
            ),
            make_col_full(
                "c_char",
                12,
                175,
                "char",
                LogicalType::Utf8,
                4,
                0,
                54,
                12,
                0,
                11,
            ),
            make_col_full(
                "c_vchar",
                13,
                167,
                "varchar",
                LogicalType::Utf8,
                100,
                0,
                -1,
                13,
                0,
                12,
            ),
            make_col_full(
                "c_nchar",
                14,
                239,
                "nchar",
                LogicalType::Utf8,
                4,
                0,
                58,
                14,
                0,
                13,
            ),
            make_col_full(
                "c_nvchar",
                15,
                231,
                "nvarchar",
                LogicalType::Utf8,
                100,
                0,
                -2,
                15,
                0,
                14,
            ),
            make_col_full(
                "c_fbin_pad",
                16,
                173,
                "binary",
                LogicalType::FixedSizeBinary(3),
                3,
                0,
                62,
                16,
                0,
                15,
            ),
            make_col_full(
                "c_fbin_nopad",
                17,
                173,
                "binary",
                LogicalType::FixedSizeBinary(2),
                -1,
                0,
                65,
                17,
                0,
                16,
            ),
            make_col_full(
                "c_bin_pad",
                18,
                173,
                "binary",
                LogicalType::Binary,
                3,
                0,
                67,
                18,
                0,
                17,
            ),
            make_col_full(
                "c_bin_nopad",
                19,
                173,
                "binary",
                LogicalType::Binary,
                -1,
                0,
                70,
                19,
                0,
                18,
            ),
            make_col_full(
                "c_uuid",
                20,
                36,
                "uniqueidentifier",
                LogicalType::Uuid,
                16,
                0,
                72,
                20,
                0,
                19,
            ),
            make_col_full(
                "c_date",
                21,
                40,
                "date",
                LogicalType::Date32,
                3,
                0,
                88,
                21,
                0,
                20,
            ),
            make_col_full(
                "c_time",
                22,
                41,
                "time",
                LogicalType::Time64Nanosecond,
                4,
                3,
                91,
                22,
                0,
                21,
            ),
            make_col_full(
                "c_dt",
                23,
                61,
                "datetime",
                LogicalType::TimestampMicrosecond,
                8,
                0,
                95,
                23,
                0,
                22,
            ),
            make_col_full(
                "c_sdt",
                24,
                58,
                "smalldatetime",
                LogicalType::TimestampMicrosecond,
                4,
                0,
                103,
                24,
                0,
                23,
            ),
            make_col_full(
                "c_dt2_us",
                25,
                42,
                "datetime2",
                LogicalType::TimestampMicrosecond,
                8,
                6,
                107,
                25,
                0,
                24,
            ),
            make_col_full(
                "c_dt2_ns",
                26,
                42,
                "datetime2",
                LogicalType::TimestampNanosecond,
                8,
                7,
                115,
                26,
                0,
                25,
            ),
        ];

        let schema = Arc::new(Schema::new(vec![
            Field::new("c_bit", DataType::Boolean, true),
            Field::new("c_bit_short", DataType::Boolean, true),
            Field::new("c_tiny", DataType::UInt8, true),
            Field::new("c_small", DataType::Int16, true),
            Field::new("c_int", DataType::Int32, true),
            Field::new("c_big", DataType::Int64, true),
            Field::new("c_real", DataType::Float32, true),
            Field::new("c_float", DataType::Float64, true),
            Field::new("c_dec", DataType::Decimal128(18, 2), true),
            Field::new("c_money", DataType::Decimal128(19, 4), true),
            Field::new("c_smoney", DataType::Decimal128(10, 4), true),
            Field::new("c_char", DataType::Utf8, true),
            Field::new("c_vchar", DataType::Utf8, true),
            Field::new("c_nchar", DataType::Utf8, true),
            Field::new("c_nvchar", DataType::Utf8, true),
            Field::new("c_fbin_pad", DataType::FixedSizeBinary(3), true),
            Field::new("c_fbin_nopad", DataType::FixedSizeBinary(2), true),
            Field::new("c_bin_pad", DataType::Binary, true),
            Field::new("c_bin_nopad", DataType::Binary, true),
            Field::new("c_uuid", DataType::FixedSizeBinary(16), true),
            Field::new("c_date", DataType::Date32, true),
            Field::new("c_time", DataType::Time64(TimeUnit::Nanosecond), true),
            Field::new(
                "c_dt",
                DataType::Timestamp(TimeUnit::Microsecond, None),
                true,
            ),
            Field::new(
                "c_sdt",
                DataType::Timestamp(TimeUnit::Microsecond, None),
                true,
            ),
            Field::new(
                "c_dt2_us",
                DataType::Timestamp(TimeUnit::Microsecond, None),
                true,
            ),
            Field::new(
                "c_dt2_ns",
                DataType::Timestamp(TimeUnit::Nanosecond, None),
                true,
            ),
        ]));

        let (lob_page, lob_ptr) = build_lob_page_and_pointer(1, 710, b"cd-lob-text");
        let lob_store = LobPageStore::from_pages(&[&lob_page]).expect("lob store");

        // Note: bit_columns[0] = true (uses nibble 0x2 for true), bit_columns[1] = false so col 1
        // arrives as Short(&[1]) to exercise the `append_cd_value(Bit, Boolean)` path!
        let mut bit_cols = vec![false; cols.len()];
        bit_cols[0] = true;

        // CD descriptors:
        //  0x0 = Null, 0x1 = ShortZero, 0x2..=0x9 = ShortLen(n-1), 0xA = Long
        let descriptors = vec![
            0x2, // 0: bit true (is_bit=true -> 0 short bytes)
            0x2, // 1: bit via Short(1B)
            0x2, // 2: tinyint (1B)
            0x1, // 3: smallint ZeroOrEmpty
            0x2, // 4: int (1B -> 0x85 -> +5)
            0x1, // 5: bigint ZeroOrEmpty
            0x5, // 6: real (4B)
            0x9, // 7: float (8B)
            0x1, // 8: decimal ZeroOrEmpty
            0x1, // 9: money ZeroOrEmpty
            0x1, // 10: smallmoney ZeroOrEmpty
            0x3, // 11: char(4) short 2B -> "Hi  "
            0xA, // 12: varchar complex long -> "cd-lob-text"
            0x3, // 13: nchar(2) short 2B -> "Z "
            0xA, // 14: nvarchar non-complex long -> "hello world"
            0x2, // 15: fbin_pad short 1B -> [0xAA, 0, 0]
            0x3, // 16: fbin_nopad short 2B -> [0x01, 0x02]
            0x2, // 17: bin_pad short 1B -> [0xBB, 0, 0]
            0x3, // 18: bin_nopad short 2B -> [0xCC, 0xDD]
            0xA, // 19: uuid long 16B
            0x1, // 20: date ZeroOrEmpty
            0x1, // 21: time(3) ZeroOrEmpty
            0x1, // 22: datetime ZeroOrEmpty
            0x1, // 23: smalldatetime ZeroOrEmpty
            0x1, // 24: datetime2(6) ZeroOrEmpty
            0x9, // 25: datetime2(7) 8B
        ];
        let mut short = Vec::new();
        short.push(1u8); // c_bit_short
        short.push(9u8); // c_tiny
        short.push(0x85u8); // c_int = +5
        short.extend_from_slice(&2.0f32.to_le_bytes()); // c_real
        short.extend_from_slice(&4.0f64.to_le_bytes()); // c_float
        short.extend_from_slice(b"Hi"); // c_char
        short.extend_from_slice(&[b'Z', 0]); // c_nchar
        short.push(0xAA); // c_fbin_pad
        short.extend_from_slice(&[0x01, 0x02]); // c_fbin_nopad
        short.push(0xBB); // c_bin_pad
        short.extend_from_slice(&[0xCC, 0xDD]); // c_bin_nopad
        let mut dt2_7 = [0u8; 8];
        dt2_7[0..5].copy_from_slice(&1u64.to_le_bytes()[..5]);
        dt2_7[5..8].copy_from_slice(&719_162u32.to_le_bytes()[..3]);
        short.extend_from_slice(&dt2_7);

        let nv_long: Vec<u8> = "hello world"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let uuid_raw = [
            0x04, 0x03, 0x02, 0x01, 0x06, 0x05, 0x08, 0x07, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E,
            0x0F, 0x10,
        ];

        let cd_raw = build_cd_record(
            0,
            &descriptors,
            &short,
            &[(&lob_ptr, true), (&nv_long, false), (&uuid_raw, false)],
        );
        let mut row_scratch = CdRecordScratch::new();
        let parsed_cd = parse_cd_record_into(&cd_raw, &bit_cols, 1, 20, 0, None, &mut row_scratch)
            .expect("parse cd");

        let mut builder = ProjectedBatchBuilder::new(Arc::clone(&schema), &cols).expect("builder");
        let budget = ByteBudget::new(8192).expect("budget");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        builder
            .append_cd_record_ref_with_lob_reserve(
                parsed_cd,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                0,
            )
            .expect("append cd");

        let page_ci_raw = build_empty_dict_ci();
        let mut anchor_scratch = CdRecordScratch::new();
        let ci = PageCompressionInfoRef::parse_ci_bytes_into(
            &page_ci_raw,
            &bit_cols,
            1,
            20,
            None,
            &mut anchor_scratch,
        )
        .expect("ci");
        let parsed_page_cd =
            parse_cd_record_page_into(&cd_raw, &bit_cols, 1, 20, 1, None, &mut row_scratch)
                .expect("page cd");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        builder
            .append_page_cd_record_ref_with_lob_reserve(
                parsed_page_cd,
                ci,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
                0,
            )
            .expect("append page cd");

        let null_descs = vec![0x0u8; cols.len()];
        let null_cd_raw = build_cd_record(0, &null_descs, &[], &[]);
        let parsed_null_page_cd =
            parse_cd_record_page_into(&null_cd_raw, &bit_cols, 1, 20, 2, None, &mut row_scratch)
                .expect("null page cd");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        builder
            .append_page_cd_record_ref_with_lob_reserve(
                parsed_null_page_cd,
                ci,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            )
            .expect("append null page cd");

        let batch = builder.finish_batch().expect("finish");
        assert_eq!(batch.num_rows(), 3);
        assert!(batch.column(0).as_boolean().value(0));
        assert!(batch.column(1).as_boolean().value(0));
        assert_eq!(batch.column(2).as_primitive::<UInt8Type>().value(0), 9);
        assert_eq!(batch.column(4).as_primitive::<Int32Type>().value(0), 5);
        assert_eq!(batch.column(11).as_string::<i32>().value(0), "Hi  ");
        assert_eq!(batch.column(12).as_string::<i32>().value(0), "cd-lob-text");
        assert_eq!(batch.column(13).as_string::<i32>().value(0), "Z ");
        assert_eq!(batch.column(14).as_string::<i32>().value(0), "hello world");
        assert_eq!(
            batch.column(15).as_fixed_size_binary().value(0),
            &[0xAA, 0, 0]
        );
        assert_eq!(
            batch.column(16).as_fixed_size_binary().value(0),
            &[0x01, 0x02]
        );
        assert_eq!(batch.column(17).as_binary::<i32>().value(0), &[0xBB, 0, 0]);
        assert_eq!(batch.column(18).as_binary::<i32>().value(0), &[0xCC, 0xDD]);
        assert_eq!(
            batch
                .column(25)
                .as_primitive::<TimestampNanosecondType>()
                .value(0),
            100
        );
        assert_eq!(batch.column(12).as_string::<i32>().value(1), "cd-lob-text");
        assert!(batch.column(0).is_null(2));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn arrow_builder_error_branches_are_strict_and_typed() {
        let empty_schema = Arc::new(Schema::empty());
        let no_bits: &[bool] = &[false];
        let one_bit: &[bool] = &[true];

        // 1. Unsupported SQL type
        let bad_sql = make_col_full("x", 1, 99, "xml", LogicalType::Utf8, -1, 0, -1, 1, 0, 0);
        assert!(matches!(
            ProjectedBatchBuilder::new(Arc::clone(&empty_schema), &[bad_sql]),
            Err(BakError::UnsupportedFeature { .. })
        ));

        // 2. datetime2 with unexpected LogicalType
        let bad_dt2 = make_col_full(
            "x",
            1,
            42,
            "datetime2",
            LogicalType::Date32,
            8,
            6,
            4,
            1,
            0,
            0,
        );
        assert!(matches!(
            ProjectedBatchBuilder::new(Arc::clone(&empty_schema), &[bad_dt2]),
            Err(BakError::UnsupportedFeature { .. })
        ));

        // 3. LogicalType with no Arrow builder (Int8)
        let bad_logical = make_col_full("x", 1, 56, "int", LogicalType::Int8, 4, 0, 4, 1, 0, 0);
        assert!(matches!(
            ProjectedBatchBuilder::new(Arc::clone(&empty_schema), &[bad_logical]),
            Err(BakError::UnsupportedFeature { .. })
        ));

        // 4. Mismatched encoding vs builder in uncompressed and CD paths
        let mismatch_col = make_col_full("x", 1, 56, "int", LogicalType::Utf8, 4, 0, 4, 1, 0, 0);
        let schema_str = Arc::new(Schema::new(vec![Field::new("x", DataType::Utf8, true)]));
        let mut b_mis = ProjectedBatchBuilder::new(
            Arc::clone(&schema_str),
            std::slice::from_ref(&mismatch_col),
        )
        .expect("builder allows construction before append");
        let mut raw_rec = vec![0x10, 0x00, 0x08, 0x00, 1, 0, 0, 0, 1, 0, 0];
        let parsed_uncomp = parse_record(&raw_rec, 1, 1, 0).expect("rec");
        assert!(matches!(
            b_mis.append_record_with_lob_reserve(
                &parsed_uncomp,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0
            ),
            Err(BakError::Core(_))
        ));
        let mut row_scratch = CdRecordScratch::new();
        let mut anchor_scratch = CdRecordScratch::new();
        let mut anchor_bit_scratch = CdRecordScratch::new();

        let cd_short = build_cd_record(0, &[0x2], &[0x81], &[]);
        let parsed_cd_short =
            parse_cd_record_into(&cd_short, no_bits, 1, 1, 0, None, &mut row_scratch).expect("cd");
        assert!(matches!(
            b_mis.append_cd_record_ref_with_lob_reserve(
                parsed_cd_short,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0
            ),
            Err(BakError::Core(_))
        ));

        // 5. Fixed column with negative max_length
        let neg_len_col = make_col_full("x", 1, 56, "int", LogicalType::Int32, -4, 0, 4, 1, 0, 0);
        let schema_i32 = Arc::new(Schema::new(vec![Field::new("x", DataType::Int32, true)]));
        let mut b_neg =
            ProjectedBatchBuilder::new(Arc::clone(&schema_i32), &[neg_len_col]).expect("b");
        assert!(matches!(
            b_neg.append_record_with_lob_reserve(
                &parsed_uncomp,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0
            ),
            Err(BakError::InvalidValue { .. })
        ));

        // 6. Complex column without LobPageStore (uncompressed, CD, PAGE CD)
        let (_, lob_ptr) = build_lob_page_and_pointer(1, 720, b"hi");
        let vcol = make_col_full(
            "v",
            1,
            167,
            "varchar",
            LogicalType::Utf8,
            100,
            0,
            -1,
            1,
            0,
            0,
        );
        raw_rec.clear();
        raw_rec.extend_from_slice(&[0x30, 0x00, 0x04, 0x00, 1, 0, 0, 1, 0]);
        let end = u16::try_from(raw_rec.len() + 2 + lob_ptr.len()).expect("u16") | 0x8000;
        raw_rec.extend_from_slice(&end.to_le_bytes());
        raw_rec.extend_from_slice(&lob_ptr);
        let parsed_cplx = parse_record(&raw_rec, 1, 1, 0).expect("cplx");
        let mut b_v =
            ProjectedBatchBuilder::new(Arc::clone(&schema_str), std::slice::from_ref(&vcol))
                .expect("bv");
        assert!(matches!(
            b_v.append_record_with_lob_reserve(&parsed_cplx, None, DEFAULT_MAX_LOB_BYTES, None, 0),
            Err(BakError::UnsupportedFeature { .. })
        ));

        let cd_cplx = build_cd_record(0, &[0xA], &[], &[(&lob_ptr, true)]);
        let parsed_cd_cplx =
            parse_cd_record_into(&cd_cplx, no_bits, 1, 1, 0, None, &mut row_scratch)
                .expect("cd cplx");
        assert!(matches!(
            b_v.append_cd_record_ref_with_lob_reserve(
                parsed_cd_cplx,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0
            ),
            Err(BakError::UnsupportedFeature { .. })
        ));

        let ci_raw = build_empty_dict_ci();
        let ci = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_raw,
            no_bits,
            1,
            1,
            None,
            &mut anchor_scratch,
        )
        .expect("ci");
        let parsed_page_cplx =
            parse_cd_record_page_into(&cd_cplx, no_bits, 1, 1, 0, None, &mut row_scratch)
                .expect("page cplx");
        assert!(matches!(
            b_v.append_page_cd_record_ref_with_lob_reserve(
                parsed_page_cplx,
                ci,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::UnsupportedFeature { .. })
        ));

        // 7. CD Bit value on non-bit builder (CD and PAGE CD)
        let cd_bit = build_cd_record(0, &[0x2], &[], &[]);
        let parsed_cd_bit = parse_cd_record_into(&cd_bit, one_bit, 1, 1, 0, None, &mut row_scratch)
            .expect("cd bit");
        assert!(matches!(
            b_v.append_cd_record_ref_with_lob_reserve(
                parsed_cd_bit,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0
            ),
            Err(BakError::InvalidValue { .. })
        ));
        let page_ci_bit = PageCompressionInfoRef::parse_ci_bytes_into(
            &ci_raw,
            one_bit,
            1,
            1,
            None,
            &mut anchor_bit_scratch,
        )
        .expect("ci bit");
        let parsed_page_bit =
            parse_cd_record_page_into(&cd_bit, one_bit, 1, 1, 0, None, &mut row_scratch)
                .expect("page bit");
        assert!(matches!(
            b_v.append_page_cd_record_ref_with_lob_reserve(
                parsed_page_bit,
                page_ci_bit,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::InvalidValue { .. })
        ));

        // 8. CD Long column & PAGE CD Complex column on bit column, and CD bit payload > 1 byte
        let bit_col = make_col_full("b", 1, 104, "bit", LogicalType::Boolean, 1, 0, 4, 1, 0, 0);
        let schema_bit = Arc::new(Schema::new(vec![Field::new("b", DataType::Boolean, true)]));
        let mut b_bit = ProjectedBatchBuilder::new(schema_bit, &[bit_col]).expect("b_bit");
        let parsed_cd_cplx =
            parse_cd_record_into(&cd_cplx, no_bits, 1, 1, 0, None, &mut row_scratch)
                .expect("cd cplx");
        assert!(matches!(
            b_bit.append_cd_record_ref_with_lob_reserve(
                parsed_cd_cplx,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0
            ),
            Err(BakError::InvalidValue { .. })
        ));
        let parsed_page_cplx =
            parse_cd_record_page_into(&cd_cplx, no_bits, 1, 1, 0, None, &mut row_scratch)
                .expect("page cplx");
        assert!(matches!(
            b_bit.append_page_cd_record_ref_with_lob_reserve(
                parsed_page_cplx,
                ci,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            ),
            Err(BakError::InvalidValue { .. })
        ));
        let cd_bit_2b = build_cd_record(0, &[0x3], &[0x01, 0x02], &[]);
        let parsed_cd_bit_2b =
            parse_cd_record_into(&cd_bit_2b, no_bits, 1, 1, 0, None, &mut row_scratch)
                .expect("cd bit 2b");
        assert!(matches!(
            b_bit.append_cd_record_ref_with_lob_reserve(
                parsed_cd_bit_2b,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0
            ),
            Err(BakError::InvalidValue { .. })
        ));

        // 9. CD PageSymbol (0xB) without PAGE CI context
        let cd_sym = build_cd_record(0, &[0xB], &[], &[(&[0x80], false)]);
        let parsed_cd_sym =
            parse_cd_record_page_into(&cd_sym, no_bits, 1, 1, 0, None, &mut row_scratch)
                .expect("cd sym");
        assert!(matches!(
            b_v.append_cd_record_ref_with_lob_reserve(
                parsed_cd_sym,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
                0
            ),
            Err(BakError::UnsupportedFeature { .. })
        ));

        // 10. Invalid Decimal128 precision/scale during finish_batch
        let bad_dec = make_col_full(
            "d",
            1,
            106,
            "decimal",
            LogicalType::Decimal {
                precision: 99,
                scale: 2,
            },
            9,
            2,
            4,
            1,
            0,
            0,
        );
        let schema_dec = Arc::new(Schema::new(vec![Field::new(
            "d",
            DataType::Decimal128(18, 2),
            true,
        )]));
        let mut b_dec = ProjectedBatchBuilder::new(schema_dec, &[bad_dec]).expect("b_dec");
        assert!(matches!(b_dec.finish_batch(), Err(BakError::Core(_))));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn cd_row_compression_decodes_all_types_and_enforces_zero_unselected_lob_fetches() {
        // Prepare multi-chunk LOB pages for an off-row nvarchar value ("Hello 🚀 LOB!")
        let full_text = "Hello 🚀 LOB!";
        let full_utf16: Vec<u8> = full_text
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let mid = full_utf16.len() / 2 - (full_utf16.len() / 2) % 2;
        let c0 = &full_utf16[..mid];
        let c1 = &full_utf16[mid..];

        let make_data_frag = |payload: &[u8]| {
            let total = u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + payload.len()).expect("len");
            let mut v = Vec::new();
            v.push(0x08);
            v.push(0x00);
            v.extend_from_slice(&total.to_le_bytes());
            v.extend_from_slice(&77u64.to_le_bytes());
            v.extend_from_slice(&3u16.to_le_bytes()); // Data
            v.extend_from_slice(payload);
            v
        };

        let make_lob_page = |ptype: u8, pid: i32, rec: &[u8]| {
            let mut p = [0u8; PAGE_SIZE];
            p[0] = 1;
            p[1] = ptype;
            p[22..24].copy_from_slice(&1u16.to_le_bytes());
            p[32..36].copy_from_slice(&pid.to_le_bytes());
            p[36..38].copy_from_slice(&1i16.to_le_bytes());
            p[PAGE_SIZE - 2..PAGE_SIZE].copy_from_slice(&96u16.to_le_bytes());
            p[96..96 + rec.len()].copy_from_slice(rec);
            p
        };

        let lob_p1 = make_lob_page(3, 801, &make_data_frag(c0));
        let lob_p2 = make_lob_page(3, 802, &make_data_frag(c1));

        // LargeRoot on TextTree (1:803) pointing to (1:801:0) + (1:802:0)
        let mut root_frag = Vec::new();
        let root_total =
            u16::try_from(BLOB_FRAGMENT_HEADER_SIZE + 6 + 2 * LOB_CHILD_LINK_SIZE).expect("len");
        root_frag.push(0x08);
        root_frag.push(0x00);
        root_frag.extend_from_slice(&root_total.to_le_bytes());
        root_frag.extend_from_slice(&77u64.to_le_bytes());
        root_frag.extend_from_slice(&5u16.to_le_bytes()); // LargeRoot
        root_frag.extend_from_slice(&2u16.to_le_bytes()); // max_links
        root_frag.extend_from_slice(&2u16.to_le_bytes()); // cur_links
        root_frag.extend_from_slice(&1u16.to_le_bytes()); // level
        for (sz, addr) in [
            (
                c0.len(),
                LobAddress {
                    file_id: 1,
                    page_id: 801,
                    slot: 0,
                },
            ),
            (
                full_utf16.len(),
                LobAddress {
                    file_id: 1,
                    page_id: 802,
                    slot: 0,
                },
            ),
        ] {
            root_frag.extend_from_slice(&(u32::try_from(sz).expect("u32")).to_le_bytes());
            root_frag.extend_from_slice(&addr.page_id.to_le_bytes());
            root_frag.extend_from_slice(&addr.file_id.to_le_bytes());
            root_frag.extend_from_slice(&addr.slot.to_le_bytes());
        }
        let lob_root = make_lob_page(4, 803, &root_frag);
        let lob_store =
            LobPageStore::from_pages(&[&lob_p1, &lob_p2, &lob_root]).expect("lob store");

        // Craft a CD record with 10 columns covering diverse P0+P1 types:
        // 0: int = -7          (1 byte: 0x80 ^ 0xF9 = 0x79 -> CD 0x2)
        // 1: bigint = 0        (0 bytes -> CD 0x1)
        // 2: bit = true        (0 bytes -> CD 0x2)
        // 3: decimal(10,2) = +55.25 (3 bytes: [1, 0x95, 0x15] -> CD 0x4)
        // 4: real = 1.5f32     (4 bytes LE -> CD 0x5)
        // 5: float = 2.25f64   (8 bytes LE -> CD 0x9)
        // 6: char(5) = "AB"    (2 bytes -> CD 0x3, re-padded to "AB   ")
        // 7: date = 1970-01-01 (3 bytes: 719_162 -> CD 0x4)
        // 8: int = NULL        (0 bytes -> CD 0x0)
        // 9: nvarchar(4000) = complex 24-byte RowOverflowPointer -> (1:803:0) (CD 0xA + 0x8000)
        let nibbles = [0x2u8, 0x1, 0x2, 0x4, 0x5, 0x9, 0x3, 0x4, 0x0, 0xa];
        let mut cd_arr = vec![0u8; nibbles.len().div_ceil(2)];
        for (i, &n) in nibbles.iter().enumerate() {
            if i % 2 == 0 {
                cd_arr[i / 2] |= n;
            } else {
                cd_arr[i / 2] |= n << 4;
            }
        }

        let mut rec = Vec::new();
        rec.push(CD_TAG_PRIMARY | CD_FLAG_HAS_LONG_DATA);
        rec.push(10u8);
        rec.extend_from_slice(&cd_arr);
        // Short data:
        rec.push(0x79); // -7 (col 0)
        // col 1 (0) and col 2 (bit=true) consume 0 bytes
        rec.extend_from_slice(&[1, 0x95, 0x15]); // +5525 (col 3)
        rec.extend_from_slice(&1.5f32.to_le_bytes()); // col 4
        rec.extend_from_slice(&2.25f64.to_le_bytes()); // col 5
        rec.extend_from_slice(b"AB"); // col 6
        let days_1970 = 719_162u32.to_le_bytes();
        rec.extend_from_slice(&days_1970[0..3]); // col 7
        // Long data (1 complex column):
        let mut ptr = [0u8; ROW_OVERFLOW_POINTER_SIZE];
        ptr[0] = COMPLEX_PTR_ROW_OVERFLOW;
        ptr[12..16].copy_from_slice(&(u32::try_from(full_utf16.len()).expect("u32")).to_le_bytes());
        ptr[16..20].copy_from_slice(&803i32.to_le_bytes());
        ptr[20..22].copy_from_slice(&1i16.to_le_bytes());
        ptr[22..24].copy_from_slice(&0u16.to_le_bytes());

        rec.extend_from_slice(&1u16.to_le_bytes());
        let long_end = u16::try_from(rec.len() + 2 + ptr.len()).expect("u16");
        rec.extend_from_slice(&(long_end | 0x8000).to_le_bytes());
        rec.extend_from_slice(&ptr);

        let bit_mask = [
            false, false, true, false, false, false, false, false, false, false,
        ];
        let mut cd_scratch = CdRecordScratch::new();
        let parsed_cd = parse_cd_record_into(&rec, &bit_mask, 1, 50, 0, None, &mut cd_scratch)
            .expect("parse CD");

        let mk = |name: &str, ord: usize, xtype: u8, sql: &str, lt: LogicalType, max_len: i16| {
            PhysicalColumn {
                name: name.to_owned(),
                column_id: i32::try_from(ord + 1).expect("i32"),
                system_type_id: xtype,
                sql_type: sql.to_owned(),
                logical_type: lt,
                nullable: true,
                max_length: max_len,
                precision: 10,
                scale: 2,
                leaf_offset: if ord == 9 { -1 } else { 4 },
                leaf_null_bit: u16::try_from(ord + 1).expect("u16"),
                leaf_bit_position: 0,
                cd_ordinal: ord,
            }
        };

        let cols = vec![
            mk("c_int", 0, 56, "int", LogicalType::Int32, 4),
            mk("c_big", 1, 127, "bigint", LogicalType::Int64, 8),
            mk("c_bit", 2, 104, "bit", LogicalType::Boolean, 1),
            mk(
                "c_dec",
                3,
                106,
                "decimal",
                LogicalType::Decimal {
                    precision: 10,
                    scale: 2,
                },
                9,
            ),
            mk("c_real", 4, 59, "real", LogicalType::Float32, 4),
            mk("c_float", 5, 62, "float", LogicalType::Float64, 8),
            mk("c_char", 6, 175, "char", LogicalType::Utf8, 5),
            mk("c_date", 7, 40, "date", LogicalType::Date32, 3),
            mk("c_null", 8, 56, "int", LogicalType::Int32, 4),
            mk("c_lob", 9, 231, "nvarchar", LogicalType::Utf8, 4000),
        ];

        // Projection WITHOUT `c_lob` -> MUST perform 0 LOB fetches (ADR 0006)!
        let sub_schema = Arc::new(Schema::new(vec![
            Field::new("c_int", DataType::Int32, true),
            Field::new("c_char", DataType::Utf8, true),
        ]));
        let mut sub_builder =
            ProjectedBatchBuilder::new(sub_schema, &[cols[0].clone(), cols[6].clone()]).expect("b");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        sub_builder
            .append_cd_record_ref_with_lob_reserve(
                parsed_cd,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            )
            .expect("append sub");
        assert_eq!(lob_store.fetch_count(), 0);
        let sub_batch = sub_builder.finish_batch().expect("finish sub");
        assert_eq!(sub_batch.column(0).as_primitive::<Int32Type>().value(0), -7);
        assert_eq!(sub_batch.column(1).as_string::<i32>().value(0), "AB   ");

        // Full projection INCLUDING `c_lob` -> resolves multi-chunk UTF-16LE LOB cleanly!
        let full_fields: Vec<Field> = cols
            .iter()
            .map(|c| c.logical_type.to_arrow_field(&c.name, true).expect("field"))
            .collect();
        let full_schema = Arc::new(Schema::new(full_fields));
        let mut full_builder = ProjectedBatchBuilder::new(full_schema, &cols).expect("full b");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        full_builder
            .append_cd_record_ref_with_lob_reserve(
                parsed_cd,
                Some(&mut store_ref),
                DEFAULT_MAX_LOB_BYTES,
                None,
                0,
            )
            .expect("append full");
        assert_eq!(lob_store.fetch_count(), 3); // root + 2 leaf chunks
        let batch = full_builder.finish_batch().expect("finish full");

        assert_eq!(batch.column(0).as_primitive::<Int32Type>().value(0), -7);
        assert_eq!(batch.column(1).as_primitive::<Int64Type>().value(0), 0);
        assert!(batch.column(2).as_boolean().value(0));
        assert_eq!(
            batch.column(3).as_primitive::<Decimal128Type>().value(0),
            5525
        );
        assert!(
            (batch.column(4).as_primitive::<Float32Type>().value(0) - 1.5).abs() < f32::EPSILON
        );
        assert!(
            (batch.column(5).as_primitive::<Float64Type>().value(0) - 2.25).abs() < f64::EPSILON
        );
        assert_eq!(batch.column(6).as_string::<i32>().value(0), "AB   ");
        assert_eq!(batch.column(7).as_primitive::<Date32Type>().value(0), 0);
        assert!(batch.column(8).is_null(0));
        assert_eq!(batch.column(9).as_string::<i32>().value(0), full_text);
    }

    fn drain_buffer_capacities(builder: &mut ProjectedBatchBuilder) -> Vec<Vec<usize>> {
        let batch = builder.finish_batch().expect("drain builder");
        batch
            .columns()
            .iter()
            .map(|col| {
                let data = col.to_data();
                let mut caps = Vec::with_capacity(data.buffers().len());
                for buf in data.buffers() {
                    caps.push(buf.capacity());
                }
                caps
            })
            .collect()
    }

    fn all_15_variant_columns() -> (SchemaRef, Vec<PhysicalColumn>) {
        let specs: Vec<(&str, u8, &str, LogicalType, i16)> = vec![
            ("c_bool", 104, "bit", LogicalType::Boolean, 1),
            ("c_u8", 48, "tinyint", LogicalType::UInt8, 1),
            ("c_i16", 52, "smallint", LogicalType::Int16, 2),
            ("c_i32", 56, "int", LogicalType::Int32, 4),
            ("c_i64", 127, "bigint", LogicalType::Int64, 8),
            ("c_f32", 59, "real", LogicalType::Float32, 4),
            ("c_f64", 62, "float", LogicalType::Float64, 8),
            (
                "c_dec",
                106,
                "decimal",
                LogicalType::Decimal {
                    precision: 18,
                    scale: 4,
                },
                9,
            ),
            ("c_utf8", 167, "varchar", LogicalType::Utf8, 256),
            ("c_bin", 165, "varbinary", LogicalType::Binary, 256),
            ("c_fsb", 173, "binary", LogicalType::FixedSizeBinary(4), 4),
            ("c_uuid", 36, "uniqueidentifier", LogicalType::Uuid, 16),
            ("c_date", 40, "date", LogicalType::Date32, 3),
            ("c_time", 41, "time", LogicalType::Time64Nanosecond, 5),
            (
                "c_ts_us",
                42,
                "datetime2",
                LogicalType::TimestampMicrosecond,
                8,
            ),
            (
                "c_ts_ns",
                42,
                "datetime2",
                LogicalType::TimestampNanosecond,
                8,
            ),
        ];

        let mut cols = Vec::with_capacity(specs.len());
        let mut fields = Vec::with_capacity(specs.len());
        let mut fixed_off = 4i16;
        let mut var_off = -1i16;
        for (idx, (name, xtype, sql_type, logical, max_len)) in specs.into_iter().enumerate() {
            let col_id = i32::try_from(idx + 1).expect("col id");
            let null_bit = u16::try_from(idx + 1).expect("null bit");
            let leaf_offset = if matches!(logical, LogicalType::Utf8 | LogicalType::Binary) {
                let off = var_off;
                var_off -= 1;
                off
            } else {
                let off = fixed_off;
                fixed_off += max_len;
                off
            };
            fields.push(logical.to_arrow_field(name, true).expect("field"));
            cols.push(make_col(
                name,
                col_id,
                xtype,
                sql_type,
                logical,
                max_len,
                leaf_offset,
                null_bit,
            ));
        }

        (Arc::new(Schema::new(fields)), cols)
    }

    fn build_uncompressed_mixed_record(
        id: i32,
        big: i64,
        dec_unscaled: i32,
        label: Option<&str>,
        blob: Option<&[u8]>,
    ) -> Vec<u8> {
        // Fixed columns: id (4B @ 4), big (8B @ 8), dec(10,2) (5B @ 16 -> 1B sign + 4B LE)
        // Fixed region total = 4 (hdr) + 4 + 8 + 5 = 21 bytes.
        let mut rec = Vec::new();
        rec.push(0x30); // Primary + NULL bitmap + variable columns
        rec.push(0x00);
        rec.extend_from_slice(&21u16.to_le_bytes());
        rec.extend_from_slice(&id.to_le_bytes());
        rec.extend_from_slice(&big.to_le_bytes());
        rec.push(u8::from(dec_unscaled >= 0));
        rec.extend_from_slice(&dec_unscaled.unsigned_abs().to_le_bytes());

        rec.extend_from_slice(&5u16.to_le_bytes()); // 5 columns in NULL bitmap
        let mut null_byte = 0u8;
        if label.is_none() {
            null_byte |= 1 << 3;
        }
        if blob.is_none() {
            null_byte |= 1 << 4;
        }
        rec.push(null_byte);

        rec.extend_from_slice(&2u16.to_le_bytes()); // 2 variable columns
        let label_bytes = label.map_or(&[][..], str::as_bytes);
        let blob_bytes = blob.unwrap_or(&[]);
        let var_data_start = rec.len() + 4;
        let end0 = u16::try_from(var_data_start + label_bytes.len()).expect("end0");
        let end1 = u16::try_from(usize::from(end0) + blob_bytes.len()).expect("end1");
        rec.extend_from_slice(&end0.to_le_bytes());
        rec.extend_from_slice(&end1.to_le_bytes());
        rec.extend_from_slice(label_bytes);
        rec.extend_from_slice(blob_bytes);
        rec
    }

    fn mixed_schema_and_cols() -> (SchemaRef, Vec<PhysicalColumn>) {
        let cols = vec![
            make_col("id", 1, 56, "int", LogicalType::Int32, 4, 4, 1),
            make_col("big", 2, 127, "bigint", LogicalType::Int64, 8, 8, 2),
            make_col(
                "amount",
                3,
                106,
                "decimal",
                LogicalType::Decimal {
                    precision: 10,
                    scale: 2,
                },
                5,
                16,
                3,
            ),
            make_col("label", 4, 167, "varchar", LogicalType::Utf8, 8000, -1, 4),
            make_col(
                "blob",
                5,
                165,
                "varbinary",
                LogicalType::Binary,
                8000,
                -2,
                5,
            ),
        ];
        let fields: Vec<Field> = cols
            .iter()
            .map(|c| c.logical_type.to_arrow_field(&c.name, true).expect("field"))
            .collect();
        (Arc::new(Schema::new(fields)), cols)
    }

    #[test]
    fn presized_construction_covers_all_15_builder_variants() {
        let (schema, cols) = all_15_variant_columns();
        let mut presized =
            ProjectedBatchBuilder::with_capacity_hint(Arc::clone(&schema), &cols, 64 * 1024, None)
                .expect("presized builder");
        let presized_caps = drain_buffer_capacities(&mut presized);
        assert_eq!(presized_caps.len(), cols.len());
        for (col, caps) in cols.iter().zip(&presized_caps) {
            if is_varlen_logical(&col.logical_type) {
                assert_eq!(caps.len(), 2, "varlen column {} has offsets+data", col.name);
                assert!(
                    caps[0] > 4,
                    "varlen {} offsets should be pre-sized",
                    col.name
                );
                assert!(caps[1] > 0, "varlen {} data should be pre-sized", col.name);
            } else {
                assert_eq!(caps.len(), 1, "fixed column {} has 1 buffer", col.name);
                assert!(caps[0] > 0, "fixed {} buffer should be pre-sized", col.name);
            }
        }

        // Draining again after `finish_batch()` leaves every builder at zero capacity.
        let drained_caps = drain_buffer_capacities(&mut presized);
        let mut zero_builder = ProjectedBatchBuilder::new(schema, &cols).expect("zero builder");
        let _ = zero_builder.finish_batch().expect("initial zero drain");
        let zero_caps = drain_buffer_capacities(&mut zero_builder);
        assert_eq!(drained_caps, zero_caps);
    }

    #[test]
    fn presized_multi_batch_resizing_and_output_parity() {
        let (schema, cols) = mixed_schema_and_cols();
        let target_batch_bytes = 2048usize;
        let row_count = 140usize;

        let mut raw_records = Vec::with_capacity(row_count);
        for i in 0..row_count {
            let id = i32::try_from(i).expect("i32");
            let big = i64::try_from(i * 100).expect("i64");
            let dec = if i % 2 == 0 { id * 10 } else { -id * 10 };
            let label = if i % 9 == 0 {
                None
            } else if i < 50 {
                Some(format!("s{i:02}"))
            } else {
                Some(format!("wide-{i:04}-{}", "a".repeat(180)))
            };
            let blob = if i % 11 == 0 {
                None
            } else if i < 50 {
                Some(vec![u8::try_from(i % 251).expect("u8"); 6])
            } else {
                Some(vec![u8::try_from(i % 251).expect("u8"); 128])
            };
            raw_records.push(build_uncompressed_mixed_record(
                id,
                big,
                dec,
                label.as_deref(),
                blob.as_deref(),
            ));
        }

        let mut baseline = ProjectedBatchBuilder::new(Arc::clone(&schema), &cols).expect("base");
        let mut presized = ProjectedBatchBuilder::with_capacity_hint(
            Arc::clone(&schema),
            &cols,
            target_batch_bytes,
            None,
        )
        .expect("presized");

        let mut baseline_batches = Vec::new();
        let mut presized_batches = Vec::new();
        for (i, raw) in raw_records.iter().enumerate() {
            let slot = u16::try_from(i).expect("slot");
            let rec = parse_record(raw, 1, 10, slot).expect("parse");
            baseline
                .append_record_with_lob_reserve(&rec, None, DEFAULT_MAX_LOB_BYTES, None, 0)
                .expect("base append");
            presized
                .append_record_with_lob_reserve(&rec, None, DEFAULT_MAX_LOB_BYTES, None, 0)
                .expect("presized append");
            if baseline.estimated_bytes() >= target_batch_bytes {
                baseline_batches.push(baseline.finish_batch().expect("base finish"));
                presized_batches.push(
                    presized
                        .finish_batch_with_next_capacity(target_batch_bytes, None)
                        .expect("presized finish"),
                );
            }
        }
        if baseline.row_count() > 0 {
            baseline_batches.push(baseline.finish_batch().expect("base final"));
            presized_batches.push(presized.finish_batch().expect("presized final"));
        }

        assert!(
            presized_batches.len() >= 8,
            "expected >= 8 batches, got {}",
            presized_batches.len()
        );
        assert_eq!(presized_batches, baseline_batches);

        // Final `finish_batch()` leaves builders drained at zero capacity.
        let final_caps = drain_buffer_capacities(&mut presized);
        let mut zero_drained =
            ProjectedBatchBuilder::new(Arc::clone(&schema), &cols).expect("zero");
        let _ = zero_drained.finish_batch().expect("initial zero drain");
        assert_eq!(final_caps, drain_buffer_capacities(&mut zero_drained));

        // Verify a mid-stream flush pre-sizes fixed and varlen buffers from the finished batch.
        let mut mid = ProjectedBatchBuilder::with_capacity_hint(
            Arc::clone(&schema),
            &cols,
            target_batch_bytes,
            None,
        )
        .expect("mid");
        let mut first_batch = None;
        for (i, raw) in raw_records.iter().enumerate() {
            let slot = u16::try_from(i).expect("slot");
            let rec = parse_record(raw, 1, 10, slot).expect("parse");
            mid.append_record_with_lob_reserve(&rec, None, DEFAULT_MAX_LOB_BYTES, None, 0)
                .expect("mid append");
            if mid.estimated_bytes() >= target_batch_bytes {
                first_batch = Some(
                    mid.finish_batch_with_next_capacity(target_batch_bytes, None)
                        .expect("mid flush"),
                );
                break;
            }
        }
        let first = first_batch.expect("must flush first batch");
        let next_caps = drain_buffer_capacities(&mut mid);
        assert!(next_caps[0][0] >= first.num_rows() * 4);
        assert!(next_caps[1][0] >= first.num_rows() * 8);
        assert!(next_caps[3][0] > 16 && next_caps[3][1] > 0);
        assert!(next_caps[4][0] > 16 && next_caps[4][1] > 0);
    }

    #[test]
    fn presized_capacity_caps_and_edge_cases() {
        let (schema, cols) = mixed_schema_and_cols();
        let mut zero_drained =
            ProjectedBatchBuilder::new(Arc::clone(&schema), &cols).expect("zero");
        let _ = zero_drained.finish_batch().expect("initial zero drain");
        let drained_zero_caps = drain_buffer_capacities(&mut zero_drained);

        // 1. target_batch_bytes == 0, max_rows == Some(0), and tight target_batch_bytes == 1
        //    never pre-allocate.
        for (target, max_rows) in [(0, None), (4 * 1024 * 1024, Some(0)), (1, None)] {
            let mut b = ProjectedBatchBuilder::with_capacity_hint(
                Arc::clone(&schema),
                &cols,
                target,
                max_rows,
            )
            .expect("zero-cap builder");
            let caps = drain_buffer_capacities(&mut b);
            assert_eq!(caps[0], vec![0]);
            assert_eq!(caps[3], vec![4, 0]);
            assert_eq!(caps[4], vec![4, 0]);
        }

        // 2. Small sample max_rows = Some(5) with 4 MiB target stays tightly bounded.
        let mut sample = ProjectedBatchBuilder::with_capacity_hint(
            Arc::clone(&schema),
            &cols,
            4 * 1024 * 1024,
            Some(5),
        )
        .expect("sample builder");
        let sample_caps = drain_buffer_capacities(&mut sample);
        assert!(sample_caps[1][0] > 0 && sample_caps[1][0] <= 128);
        assert!(
            sample_caps[3][1] > 0 && sample_caps[3][1] <= 5 * INITIAL_VARLEN_BYTES_PER_ROW + 64
        );

        // 3. Mid-stream flush scales varlen down for remaining_rows < prev_rows and respects
        //    remaining_rows == Some(0), next_target_bytes == 0, and shrinking next_target_bytes.
        let wide_label = "x".repeat(200);
        let wide_blob = vec![0xABu8; 200];
        let raw = build_uncompressed_mixed_record(1, 2, 100, Some(&wide_label), Some(&wide_blob));
        let rec = parse_record(&raw, 1, 1, 0).expect("parse");

        let mut b = ProjectedBatchBuilder::new(Arc::clone(&schema), &cols).expect("b");
        for _ in 0..20 {
            b.append_record_with_lob_reserve(&rec, None, DEFAULT_MAX_LOB_BYTES, None, 0)
                .expect("append");
        }
        let _ = b
            .finish_batch_with_next_capacity(64 * 1024, Some(2))
            .expect("flush with remaining_rows=2");
        let scaled_caps = drain_buffer_capacities(&mut b);
        assert!(
            scaled_caps[3][1] >= 400 && scaled_caps[3][1] <= 512,
            "scaled utf8 capacity for 2 rows should be ~400B, got {}",
            scaled_caps[3][1]
        );

        // Shrinking next_target_bytes caps varlen data capacity within next_target_bytes.
        for _ in 0..20 {
            b.append_record_with_lob_reserve(&rec, None, DEFAULT_MAX_LOB_BYTES, None, 0)
                .expect("append");
        }
        let _ = b
            .finish_batch_with_next_capacity(512, None)
            .expect("flush with tight next_target_bytes=512");
        let tight_caps = drain_buffer_capacities(&mut b);
        assert!(tight_caps[3][1] + tight_caps[4][1] <= 512 + 2 * 64);

        // remaining_rows == Some(0) skips re-allocation.
        b.append_record_with_lob_reserve(&rec, None, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect("append");
        let _ = b
            .finish_batch_with_next_capacity(64 * 1024, Some(0))
            .expect("flush with remaining_rows=0");
        assert_eq!(drain_buffer_capacities(&mut b), drained_zero_caps);

        // next_target_bytes == 0 skips re-allocation.
        b.append_record_with_lob_reserve(&rec, None, DEFAULT_MAX_LOB_BYTES, None, 0)
            .expect("append");
        let _ = b
            .finish_batch_with_next_capacity(0, None)
            .expect("flush with next_target_bytes=0");
        assert_eq!(drain_buffer_capacities(&mut b), drained_zero_caps);

        // 4. Overflow-safe arithmetic and negative FixedSizeBinary rejection.
        let wide_col = make_col(
            "wide_fsb",
            1,
            173,
            "binary",
            LogicalType::FixedSizeBinary(i32::MAX),
            8000,
            4,
            1,
        );
        let (rows, data) = compute_initial_capacities(&[wide_col], usize::MAX, None);
        assert!(rows > 0);
        assert_eq!(data, 0);
        assert_eq!(scale_bytes(usize::MAX, 1, 2), usize::MAX / 2);
        assert!(matches!(
            make_builder(&LogicalType::FixedSizeBinary(-1), 4, 0),
            Err(BakError::UnsupportedFeature { .. })
        ));
    }
}
