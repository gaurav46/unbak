//! Projected Apache Arrow [`RecordBatch`] builder with mandatory projection pushdown (ADR 0006).
//!
//! Only columns present in the active [`unbak_core::Projection`] are constructed, sliced from
//! records, decoded, or buffered. Unselected columns are never read or allocated.

use std::sync::Arc;

use arrow_array::ArrayRef;
use arrow_array::RecordBatch;
use arrow_array::builder::{
    BinaryBuilder, BooleanBuilder, Date32Builder, Decimal128Builder, FixedSizeBinaryBuilder,
    Float32Builder, Float64Builder, Int16Builder, Int32Builder, Int64Builder, StringBuilder,
    Time64NanosecondBuilder, TimestampMicrosecondBuilder, TimestampNanosecondBuilder, UInt8Builder,
};
use arrow_schema::SchemaRef;
use unbak_core::Error as CoreError;
use unbak_types::LogicalType;

use crate::catalog::PhysicalColumn;
use crate::error::{BakError, BakResult};
use crate::record::ParsedRecord;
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
    CharOrVarchar,
    NCharOrNVarchar,
    FixedBinary,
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

    /// Decode ONLY the projected columns of `record` and append one row into the Arrow builders.
    ///
    /// Unselected columns in the table are never sliced or decoded (ADR 0006).
    ///
    /// # Errors
    /// Returns [`BakError`] if a projected column fails bounds validation or wire decoding.
    pub fn append_record(&mut self, record: &ParsedRecord<'_>) -> BakResult<()> {
        let mut row_bytes = 0usize;

        for slot in &mut self.slots {
            if record.is_null(slot.meta.leaf_null_bit) {
                append_null(&mut slot.builder);
                continue;
            }

            let raw = if slot.meta.leaf_offset >= 0 {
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
                record.fixed_slice(offset, len)?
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
                    return Err(BakError::UnsupportedFeature {
                        detail: "row-overflow / LOB complex variable column is not supported in P0",
                    });
                }
                var_slice.bytes
            };

            row_bytes = row_bytes.saturating_add(raw.len().max(1));
            append_value(
                &mut slot.builder,
                slot.encoding,
                raw,
                &slot.meta.name,
                &slot.meta.sql_type,
                &mut self.string_scratch,
            )?;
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
        "char" | "varchar" => Ok(ColumnEncoding::CharOrVarchar),
        "nchar" | "nvarchar" => Ok(ColumnEncoding::NCharOrNVarchar),
        "binary" => Ok(ColumnEncoding::FixedBinary),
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
            detail: "SQL Server column type is not supported in P0",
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
            detail: "logical type has no P0 Arrow builder in source-mssql-bak",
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
        (ColumnEncoding::CharOrVarchar, ColumnBuilderKind::Utf8(b)) => {
            let s = decode_cp1252_into(raw, scratch);
            b.append_value(s);
        }
        (ColumnEncoding::NCharOrNVarchar, ColumnBuilderKind::Utf8(b)) => {
            let s = decode_utf16le_into(raw, scratch, column, sql_type)?;
            b.append_value(s);
        }
        (ColumnEncoding::FixedBinary, ColumnBuilderKind::FixedSizeBinary(b)) => {
            b.append_value(raw)
                .map_err(|e| BakError::Core(CoreError::arrow("fixed_size_binary", &e)))?;
        }
        (ColumnEncoding::FixedBinary | ColumnEncoding::VarBinary, ColumnBuilderKind::Binary(b)) => {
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
