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
    PageCompressionInfo, ResolvedPageColumn, is_page_compressed, resolve_page_cd_column,
};
use crate::record::{ParsedRecord, parse_record};
use crate::record_cd::{
    CdColumnValue, ParsedCdRecord, decode_cd_bigint, decode_cd_char_into, decode_cd_date,
    decode_cd_datetime_us, decode_cd_datetime2_ns, decode_cd_datetime2_us, decode_cd_decimal,
    decode_cd_fixed_binary, decode_cd_float, decode_cd_int, decode_cd_money, decode_cd_nchar_into,
    decode_cd_real, decode_cd_smalldatetime_us, decode_cd_smallint, decode_cd_smallmoney,
    decode_cd_time_ns, decode_cd_tinyint, decode_cd_uniqueidentifier, is_cd_record,
    parse_cd_record, parse_cd_record_page,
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

struct ProjectedColumnSlot {
    meta: PhysicalColumn,
    encoding: ColumnEncoding,
    builder: ColumnBuilderKind,
}

/// Stateful Arrow [`RecordBatch`] builder covering strictly the projected column subset.
pub struct ProjectedBatchBuilder {
    schema: SchemaRef,
    slots: Vec<ProjectedColumnSlot>,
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

        for col in projected_columns {
            let encoding = resolve_encoding(col)?;
            let builder = make_builder(&col.logical_type)?;
            slots.push(ProjectedColumnSlot {
                meta: col.clone(),
                encoding,
                builder,
            });
        }

        Ok(Self {
            schema,
            slots,
            row_count: 0,
            estimated_bytes: 0,
            string_scratch: String::with_capacity(256),
            binary_scratch: Vec::new(),
            page_symbol_scratch: Vec::new(),
        })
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
    pub(crate) fn collect_complex_pointers_in_page(
        &mut self,
        page: &Page<'_>,
        cd_bit_mask: &[bool],
        resume_slot: Option<u16>,
        max_live_rows: Option<usize>,
        out: &mut Vec<ParsedComplexPointer>,
    ) -> BakResult<usize> {
        let hdr = page.header();
        let page_ci = if is_page_compressed(page) {
            Some(PageCompressionInfo::parse(page, cd_bit_mask)?)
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
            if let Some(ci) = page_ci.as_ref() {
                let cd =
                    parse_cd_record_page(rec_slice, cd_bit_mask, hdr.file_id, hdr.page_id, slot)?;
                if !cd.is_live_data() {
                    continue;
                }
                for col_slot in &self.slots {
                    if let ResolvedPageColumn::Complex(var_slice) = resolve_page_cd_column(
                        &cd,
                        ci,
                        col_slot.meta.cd_ordinal,
                        &mut self.page_symbol_scratch,
                    )? {
                        out.push(parse_complex_pointer(var_slice.bytes)?);
                    }
                }
            } else if is_cd_record(rec_slice) {
                let cd = parse_cd_record(rec_slice, cd_bit_mask, hdr.file_id, hdr.page_id, slot)?;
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
        let mut store_ref = lob_store.map(LobStoreRef::Borrowed);
        self.append_cd_record_with_lob_reserve(record, store_ref.as_mut(), max_lob_bytes, budget, 0)
    }

    pub(crate) fn append_cd_record_with_lob_reserve(
        &mut self,
        record: &ParsedCdRecord<'_>,
        mut lob_store: Option<&mut LobStoreRef<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        lob_reserved_bytes: usize,
    ) -> BakResult<()> {
        let mut row_bytes = 0usize;

        for slot in &mut self.slots {
            match record.column_value(slot.meta.cd_ordinal)? {
                CdColumnValue::Null => {
                    append_null(&mut slot.builder);
                }
                CdColumnValue::Bit(flag) => match &mut slot.builder {
                    ColumnBuilderKind::Boolean(b) => {
                        b.append_value(flag);
                        row_bytes = row_bytes.saturating_add(1);
                    }
                    _ => {
                        return Err(BakError::InvalidValue {
                            column: slot.meta.name.clone(),
                            sql_type: slot.meta.sql_type.clone(),
                            detail: "CD bit value encountered for non-bit Arrow builder",
                        });
                    }
                },
                CdColumnValue::ZeroOrEmpty => {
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
                CdColumnValue::Short(raw) => {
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
                CdColumnValue::Long(var_slice) => {
                    if matches!(slot.encoding, ColumnEncoding::Bit { .. }) {
                        return Err(BakError::InvalidValue {
                            column: slot.meta.name.clone(),
                            sql_type: slot.meta.sql_type.clone(),
                            detail: "CD long column is invalid for bit column",
                        });
                    }
                    if var_slice.is_complex {
                        let store = lob_store.as_deref_mut().ok_or(BakError::UnsupportedFeature {
                            detail: "complex CD row-overflow/LOB column encountered without LobPageStore",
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
                    } else {
                        let raw = var_slice.bytes;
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
                CdColumnValue::PageSymbol(_) => {
                    return Err(BakError::UnsupportedFeature {
                        detail: "PAGE compression dictionary symbols (CD 0xB) require PAGE CI context",
                    });
                }
            }
        }

        self.row_count += 1;
        self.estimated_bytes = self.estimated_bytes.saturating_add(row_bytes);
        Ok(())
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
        let mut store_ref = lob_store.map(LobStoreRef::Borrowed);
        self.append_page_cd_record_with_lob_reserve(
            record,
            ci,
            store_ref.as_mut(),
            max_lob_bytes,
            budget,
            0,
        )
    }

    pub(crate) fn append_page_cd_record_with_lob_reserve(
        &mut self,
        record: &ParsedCdRecord<'_>,
        ci: &PageCompressionInfo<'_>,
        mut lob_store: Option<&mut LobStoreRef<'_>>,
        max_lob_bytes: usize,
        budget: Option<&ByteBudget>,
        lob_reserved_bytes: usize,
    ) -> BakResult<()> {
        let mut row_bytes = 0usize;

        for slot in &mut self.slots {
            match resolve_page_cd_column(
                record,
                ci,
                slot.meta.cd_ordinal,
                &mut self.page_symbol_scratch,
            )? {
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
                            detail: "PAGE CD bit value encountered for non-bit Arrow builder",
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
                            detail: "PAGE CD complex column is invalid for bit column",
                        });
                    }
                    let store = lob_store.as_deref_mut().ok_or(BakError::UnsupportedFeature {
                        detail: "complex PAGE CD row-overflow/LOB column encountered without LobPageStore",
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
}
