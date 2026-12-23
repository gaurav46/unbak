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
use crate::lob::{
    DEFAULT_MAX_LOB_BYTES, LobPageStore, LobStoreRef, ParsedComplexPointer, parse_complex_pointer,
};
use crate::page::Page;
use crate::page_compression::{
    PageCompressionInfo, PageCompressionInfoRef, ResolvedPageColumn, is_page_compressed,
    resolve_page_cd_column_ref,
};
use crate::record::{ParsedRecord, parse_record};
use crate::record_cd::{
    CdColumnValue, CdRecordScratch, ParsedCdRecord, ParsedCdRecordRef, decode_cd_bigint,
    decode_cd_char_into, decode_cd_date, decode_cd_datetime_us, decode_cd_datetime2_ns,
    decode_cd_datetime2_us, decode_cd_decimal, decode_cd_fixed_binary, decode_cd_float,
    decode_cd_int, decode_cd_money, decode_cd_nchar_into, decode_cd_real,
    decode_cd_smalldatetime_us, decode_cd_smallint, decode_cd_smallmoney, decode_cd_time_ns,
    decode_cd_tinyint, decode_cd_uniqueidentifier, is_cd_record, parse_cd_record_into,
    parse_cd_record_page_into,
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
    /// Construct a new batch builder for the exact ordered `projected_columns` and `schema`.
    ///
    /// # Errors
    /// Returns [`BakError`] if any projected column's type combination is unsupported.
    pub fn new(schema: SchemaRef, projected_columns: &[PhysicalColumn]) -> BakResult<Self> {
        let mut slots = Vec::with_capacity(projected_columns.len());
        let mut max_cd_ordinal: Option<usize> = None;

        for col in projected_columns {
            let encoding = resolve_encoding(col)?;
            let builder = make_builder(&col.logical_type)?;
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

    /// Decode ONLY the projected columns of an uncompressed `record` (without a LOB store) and
    /// append one row into the Arrow builders.
    ///
    /// Unselected columns in the table are never sliced or decoded (ADR 0006).
    ///
    /// # Errors
    /// Returns [`BakError`] if a projected column fails bounds validation, encounters an
    /// unresolvable complex pointer, or fails wire decoding.
    pub fn append_record(&mut self, record: &ParsedRecord<'_>) -> BakResult<()> {
        self.append_record_with_lob(record, None, DEFAULT_MAX_LOB_BYTES, None)
    }

    /// Decode ONLY the projected columns of an uncompressed `record`, resolving projected
    /// row-overflow / in-row LOB complex pointers through `lob_store` when present.
    ///
    /// Unselected columns are never sliced and NEVER trigger LOB fetches (ADR 0006).
    ///
    /// # Errors
    /// Returns [`BakError`] if a projected column fails bounds validation, LOB resolution, or
    /// wire decoding.
    pub fn append_record_with_lob(
        &mut self,
        record: &ParsedRecord<'_>,
        lob_store: Option<&LobPageStore<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
    ) -> BakResult<()> {
        let mut store_ref = lob_store.map(LobStoreRef::Borrowed);
        self.append_record_with_lob_reserve(record, store_ref.as_mut(), max_lob_bytes, budget, 0)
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
            Some(PageCompressionInfo::parse_into(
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

    /// Decode ONLY the projected columns of a SQL Server `ROW`-compressed (`CD`) record without a
    /// LOB store.
    ///
    /// # Errors
    /// Returns [`BakError`] if a projected column fails CD parsing or wire decoding.
    pub fn append_cd_record(&mut self, record: &ParsedCdRecord<'_>) -> BakResult<()> {
        self.append_cd_record_with_lob(record, None, DEFAULT_MAX_LOB_BYTES, None)
    }

    /// Decode ONLY the projected columns of a SQL Server `ROW`-compressed (`CD`) record,
    /// resolving any projected complex long-region row-overflow/LOB pointers through `lob_store`.
    ///
    /// Unselected columns are never decoded or LOB-resolved (ADR 0006).
    ///
    /// # Errors
    /// Returns [`BakError`] if a projected column fails CD parsing, LOB resolution, or wire
    /// decoding.
    pub fn append_cd_record_with_lob(
        &mut self,
        record: &ParsedCdRecord<'_>,
        lob_store: Option<&LobPageStore<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
    ) -> BakResult<()> {
        self.append_cd_record_ref_with_lob(record.as_ref(), lob_store, max_lob_bytes, budget)
    }

    /// Decode ONLY the projected columns of a borrowed SQL Server `ROW`-compressed (`CD`) record
    /// backed by a reusable [`CdRecordScratch`], resolving any projected complex long-region
    /// row-overflow/LOB pointers through `lob_store`.
    ///
    /// # Errors
    /// Returns [`BakError`] if a projected column fails CD parsing, LOB resolution, or wire
    /// decoding.
    pub fn append_cd_record_ref_with_lob(
        &mut self,
        record: ParsedCdRecordRef<'_, '_>,
        lob_store: Option<&LobPageStore<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
    ) -> BakResult<()> {
        let mut store_ref = lob_store.map(LobStoreRef::Borrowed);
        self.append_cd_record_ref_with_lob_reserve(
            record,
            store_ref.as_mut(),
            max_lob_bytes,
            budget,
            0,
        )
    }

    #[cfg(test)]
    pub(crate) fn append_cd_record_with_lob_reserve(
        &mut self,
        record: &ParsedCdRecord<'_>,
        lob_store: Option<&mut LobStoreRef<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        lob_reserved_bytes: usize,
    ) -> BakResult<()> {
        self.append_cd_record_ref_with_lob_reserve(
            record.as_ref(),
            lob_store,
            max_lob_bytes,
            budget,
            lob_reserved_bytes,
        )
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

    /// Decode ONLY the projected columns of a SQL Server `PAGE`-compressed `CD` record, resolving
    /// `0xB` page dictionary & column prefix symbols through `ci` and optional complex pointers
    /// through `lob_store`.
    ///
    /// Unselected columns are never dictionary-looked-up, prefix-expanded, decoded, or
    /// LOB-resolved (ADR 0006).
    ///
    /// # Errors
    /// Returns [`BakError`] if a projected column fails PAGE symbol expansion, LOB resolution, or
    /// wire decoding.
    pub fn append_page_cd_record_with_lob(
        &mut self,
        record: &ParsedCdRecord<'_>,
        ci: &PageCompressionInfo<'_>,
        lob_store: Option<&LobPageStore<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
    ) -> BakResult<()> {
        self.append_page_cd_record_ref_with_lob(
            record.as_ref(),
            ci.as_ref(),
            lob_store,
            max_lob_bytes,
            budget,
        )
    }

    /// Decode ONLY the projected columns of a borrowed SQL Server `PAGE`-compressed `CD` record
    /// against a borrowed [`PageCompressionInfoRef`], resolving `0xB` symbols and optional complex
    /// pointers through `lob_store`.
    ///
    /// # Errors
    /// Returns [`BakError`] if a projected column fails PAGE symbol expansion, LOB resolution, or
    /// wire decoding.
    pub fn append_page_cd_record_ref_with_lob(
        &mut self,
        record: ParsedCdRecordRef<'_, '_>,
        ci: PageCompressionInfoRef<'_, '_>,
        lob_store: Option<&LobPageStore<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
    ) -> BakResult<()> {
        let mut store_ref = lob_store.map(LobStoreRef::Borrowed);
        self.append_page_cd_record_ref_with_lob_reserve(
            record,
            ci,
            store_ref.as_mut(),
            max_lob_bytes,
            budget,
            0,
        )
    }

    #[cfg(test)]
    pub(crate) fn append_page_cd_record_with_lob_reserve(
        &mut self,
        record: &ParsedCdRecord<'_>,
        ci: &PageCompressionInfo<'_>,
        lob_store: Option<&mut LobStoreRef<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        lob_reserved_bytes: usize,
    ) -> BakResult<()> {
        self.append_page_cd_record_ref_with_lob_reserve(
            record.as_ref(),
            ci.as_ref(),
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

    /// Finish all buffered rows into an Arrow [`RecordBatch`] and reset internal counters so the
    /// builder can immediately accumulate the next batch.
    ///
    /// # Errors
    /// Returns [`BakError::Core`] with a scrubbed [`CoreError::Arrow`] if Arrow construction fails.
    pub fn finish_batch(&mut self) -> BakResult<RecordBatch> {
        let mut arrays: Vec<ArrayRef> = Vec::with_capacity(self.slots.len());
        for slot in &mut self.slots {
            arrays.push(finish_column_array(&mut slot.builder)?);
        }

        self.row_count = 0;
        self.estimated_bytes = 0;

        RecordBatch::try_new(Arc::clone(&self.schema), arrays)
            .map_err(|e| BakError::Core(CoreError::arrow("source_mssql_bak_batch", &e)))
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

fn make_builder(logical_type: &LogicalType) -> BakResult<ColumnBuilderKind> {
    match *logical_type {
        LogicalType::Boolean => Ok(ColumnBuilderKind::Boolean(BooleanBuilder::new())),
        LogicalType::UInt8 => Ok(ColumnBuilderKind::UInt8(UInt8Builder::new())),
        LogicalType::Int16 => Ok(ColumnBuilderKind::Int16(Int16Builder::new())),
        LogicalType::Int32 => Ok(ColumnBuilderKind::Int32(Int32Builder::new())),
        LogicalType::Int64 => Ok(ColumnBuilderKind::Int64(Int64Builder::new())),
        LogicalType::Float32 => Ok(ColumnBuilderKind::Float32(Float32Builder::new())),
        LogicalType::Float64 => Ok(ColumnBuilderKind::Float64(Float64Builder::new())),
        LogicalType::Decimal { precision, scale } => Ok(ColumnBuilderKind::Decimal128 {
            builder: Decimal128Builder::new(),
            precision,
            scale,
        }),
        LogicalType::Utf8 => Ok(ColumnBuilderKind::Utf8(StringBuilder::new())),
        LogicalType::Binary => Ok(ColumnBuilderKind::Binary(BinaryBuilder::new())),
        LogicalType::FixedSizeBinary(len) => Ok(ColumnBuilderKind::FixedSizeBinary(
            FixedSizeBinaryBuilder::new(len),
        )),
        LogicalType::Uuid => Ok(ColumnBuilderKind::FixedSizeBinary(
            FixedSizeBinaryBuilder::new(16),
        )),
        LogicalType::Date32 => Ok(ColumnBuilderKind::Date32(Date32Builder::new())),
        LogicalType::Time64Nanosecond => Ok(ColumnBuilderKind::Time64Nanosecond(
            Time64NanosecondBuilder::new(),
        )),
        LogicalType::TimestampMicrosecond => Ok(ColumnBuilderKind::TimestampMicrosecond(
            TimestampMicrosecondBuilder::new(),
        )),
        LogicalType::TimestampNanosecond => Ok(ColumnBuilderKind::TimestampNanosecond(
            TimestampNanosecondBuilder::new(),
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

fn finish_column_array(builder: &mut ColumnBuilderKind) -> BakResult<ArrayRef> {
    let array: ArrayRef = match builder {
        ColumnBuilderKind::Boolean(b) => Arc::new(b.finish()),
        ColumnBuilderKind::UInt8(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Int16(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Int32(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Int64(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Float32(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Float64(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Decimal128 {
            builder: b,
            precision,
            scale,
        } => {
            let arr = b
                .finish()
                .with_precision_and_scale(*precision, *scale)
                .map_err(|e| BakError::Core(CoreError::arrow("decimal128_finish", &e)))?;
            Arc::new(arr)
        }
        ColumnBuilderKind::Utf8(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Binary(b) => Arc::new(b.finish()),
        ColumnBuilderKind::FixedSizeBinary(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Date32(b) => Arc::new(b.finish()),
        ColumnBuilderKind::Time64Nanosecond(b) => Arc::new(b.finish()),
        ColumnBuilderKind::TimestampMicrosecond(b) => Arc::new(b.finish()),
        ColumnBuilderKind::TimestampNanosecond(b) => Arc::new(b.finish()),
    };
    Ok(array)
}

#[cfg(test)]
mod tests {
    use arrow_array::cast::AsArray;
    use arrow_array::types::Int32Type;
    use arrow_schema::{DataType, Field, Schema};

    use super::*;
    use crate::lob::{
        BLOB_FRAGMENT_HEADER_SIZE, COMPLEX_PTR_ROW_OVERFLOW, ROW_OVERFLOW_POINTER_SIZE,
    };
    use crate::page::PAGE_SIZE;
    use crate::record::parse_record;
    use crate::record_cd::{parse_cd_record, parse_cd_record_page};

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
        builder_id
            .append_record_with_lob(&parsed, Some(&lob_store), DEFAULT_MAX_LOB_BYTES, None)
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
        builder_both
            .append_record_with_lob(
                &parsed,
                Some(&lob_store),
                DEFAULT_MAX_LOB_BYTES,
                Some(&budget),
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
        let row_cd = parse_cd_record(&row_cd_bytes, &bit_mask, 1, 101, 0).expect("parse row cd");
        let budget = ByteBudget::new(4096).expect("budget");

        let mut row_builder = ProjectedBatchBuilder::new(schema, &cols).expect("b");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        row_builder
            .append_cd_record_with_lob_reserve(
                &row_cd,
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
        let ci =
            PageCompressionInfo::parse_ci_bytes(&ci_bytes, &bit_mask, 1, 102).expect("parse ci");
        let dict_sym = [0x80u8]; // PAGE_SYM_COMPACT_DICT_BIT | index 0

        let page_cd_bytes = craft_cd_record_with_flags(
            &[0x0, 0x2, 0x1, 0xb, 0xa, 0xa],
            &[],
            &[(&dict_sym, false), (long_txt, false), (&lob_ptr, true)],
        );
        let page_cd =
            parse_cd_record_page(&page_cd_bytes, &bit_mask, 1, 102, 1).expect("parse page cd");
        let budget = ByteBudget::new(4096).expect("budget");

        let mut page_builder = ProjectedBatchBuilder::new(schema, &cols).expect("pb");
        let mut store_ref = LobStoreRef::Borrowed(&lob_store);
        page_builder
            .append_page_cd_record_with_lob_reserve(
                &page_cd,
                &ci,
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

        // 1) Bit value encountered for non-bit Arrow builder.
        let bit_rec_bytes = craft_cd_record_with_flags(&[0x2], &[], &[]);
        let bit_rec = parse_cd_record(&bit_rec_bytes, &[true], 1, 200, 0).expect("parse");
        let mut b = ProjectedBatchBuilder::new(int_schema, &[int_col]).expect("b");
        assert!(matches!(
            b.append_cd_record(&bit_rec),
            Err(BakError::InvalidValue {
                detail: "CD bit value encountered for non-bit Arrow builder",
                ..
            })
        ));

        // 2) Long column on Bit column must fail even when is_complex == false.
        let long_inline_bytes = craft_cd_record_with_flags(&[0xa], &[], &[(b"\x01", false)]);
        let long_inline_rec =
            parse_cd_record(&long_inline_bytes, &[true], 1, 201, 0).expect("parse");
        let mut b_bit =
            ProjectedBatchBuilder::new(Arc::clone(&bit_schema), std::slice::from_ref(&bit_col))
                .expect("b_bit");
        assert!(matches!(
            b_bit.append_cd_record(&long_inline_rec),
            Err(BakError::InvalidValue {
                detail: "CD long column is invalid for bit column",
                ..
            })
        ));

        // 3) Complex long column on Bit column.
        let lob_ptr = build_row_overflow_ptr(720, 12);
        let complex_bytes = craft_cd_record_with_flags(&[0xa], &[], &[(&lob_ptr, true)]);
        let complex_rec_bit = parse_cd_record(&complex_bytes, &[true], 1, 202, 0).expect("parse");
        let mut b_bit_complex = ProjectedBatchBuilder::new(bit_schema, &[bit_col]).expect("b");
        assert!(matches!(
            b_bit_complex.append_cd_record(&complex_rec_bit),
            Err(BakError::InvalidValue {
                detail: "CD long column is invalid for bit column",
                ..
            })
        ));

        // 4) Complex column without LobPageStore.
        let complex_rec_txt = parse_cd_record(&complex_bytes, &[false], 1, 203, 0).expect("parse");
        let mut b_txt =
            ProjectedBatchBuilder::new(Arc::clone(&txt_schema), std::slice::from_ref(&txt_col))
                .expect("b_txt");
        assert!(matches!(
            b_txt.append_cd_record(&complex_rec_txt),
            Err(BakError::UnsupportedFeature {
                detail: "complex CD row-overflow/LOB column encountered without LobPageStore",
            })
        ));

        // 5) PageSymbol (0xB) without PAGE CI context.
        let sym_bytes = craft_cd_record_with_flags(&[0xb], &[], &[(&[0x80u8], false)]);
        let sym_rec = parse_cd_record_page(&sym_bytes, &[false], 1, 204, 0).expect("parse");
        let mut b_sym = ProjectedBatchBuilder::new(txt_schema, &[txt_col]).expect("b_sym");
        assert!(matches!(
            b_sym.append_cd_record(&sym_rec),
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
        let ci_non_bit =
            PageCompressionInfo::parse_ci_bytes(&ci_bytes, &[false], 1, 200).expect("ci");
        let ci_bit = PageCompressionInfo::parse_ci_bytes(&ci_bytes, &[true], 1, 200).expect("ci");

        // 1) Bit value encountered for non-bit Arrow builder.
        let bit_rec_bytes = craft_cd_record_with_flags(&[0x2], &[], &[]);
        let bit_rec = parse_cd_record(&bit_rec_bytes, &[true], 1, 200, 0).expect("parse");
        let mut pb = ProjectedBatchBuilder::new(int_schema, &[int_col]).expect("pb");
        assert!(matches!(
            pb.append_page_cd_record_with_lob(&bit_rec, &ci_bit, None, DEFAULT_MAX_LOB_BYTES, None),
            Err(BakError::InvalidValue {
                detail: "PAGE CD bit value encountered for non-bit Arrow builder",
                ..
            })
        ));

        // 2) Complex column on Bit column.
        let lob_ptr = build_row_overflow_ptr(720, 12);
        let complex_bytes = craft_cd_record_with_flags(&[0xa], &[], &[(&lob_ptr, true)]);
        let complex_rec_bit = parse_cd_record(&complex_bytes, &[true], 1, 202, 0).expect("parse");
        let mut pb_bit_complex = ProjectedBatchBuilder::new(bit_schema, &[bit_col]).expect("pb");
        assert!(matches!(
            pb_bit_complex.append_page_cd_record_with_lob(
                &complex_rec_bit,
                &ci_bit,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
            ),
            Err(BakError::InvalidValue {
                detail: "PAGE CD complex column is invalid for bit column",
                ..
            })
        ));

        // 3) Complex column without LobPageStore.
        let complex_rec_txt = parse_cd_record(&complex_bytes, &[false], 1, 203, 0).expect("parse");
        let mut pb_txt = ProjectedBatchBuilder::new(txt_schema, &[txt_col]).expect("pb_txt");
        assert!(matches!(
            pb_txt.append_page_cd_record_with_lob(
                &complex_rec_txt,
                &ci_non_bit,
                None,
                DEFAULT_MAX_LOB_BYTES,
                None,
            ),
            Err(BakError::UnsupportedFeature {
                detail: "complex PAGE CD row-overflow/LOB column encountered without LobPageStore",
            })
        ));
    }
}
