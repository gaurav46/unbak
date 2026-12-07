//! Byte-exact, cell-by-cell typed Apache Arrow [`RecordBatch`] comparator.
//!
//! Verifies exact schema equality (field names, nullability, physical Arrow [`DataType`], and
//! `unbak.logical_type` metadata), row counts, NULL bitmaps, and typed cell equality across
//! every Arrow type produced by `unbak-types`.
//!
//! # Data safety (ADR 0009)
//!
//! [`OracleDiff`] NEVER stores, formats, or prints raw row or cell values. Both `Display` and
//! `Debug` emit only structural schema metadata, row indices, column names, and mismatch reasons.

use std::cmp::Ordering;
use std::fmt;

use arrow_array::{
    Array, BinaryArray, BooleanArray, Date32Array, Decimal128Array, FixedSizeBinaryArray,
    Float32Array, Float64Array, Int8Array, Int16Array, Int32Array, Int64Array, LargeBinaryArray,
    LargeStringArray, RecordBatch, StringArray, Time64NanosecondArray, TimestampMicrosecondArray,
    TimestampNanosecondArray, UInt8Array,
};
use arrow_schema::{DataType, Field, Schema, TimeUnit};
use thiserror::Error;
use unbak_types::LOGICAL_TYPE_METADATA_KEY;

/// Maximum number of individual [`CellMismatch`] entries retained in [`OracleDiff::CellMismatch`].
const MAX_REPORTED_MISMATCHES: usize = 32;

/// Row ordering strategy for [`compare_batch_slices`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompareOrder<'a> {
    /// Compare rows in exact positional order across batch boundaries.
    Exact,
    /// Sort both expected and actual rows stably by the given key column names before comparing.
    SortByKeys(&'a [&'a str]),
}

/// Data-safe classification of a single cell mismatch.
///
/// Never carries raw cell values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CellMismatchReason {
    /// Expected `NULL`, found a non-`NULL` value.
    ExpectedNullFoundValue,
    /// Expected a non-`NULL` value, found `NULL`.
    ExpectedValueFoundNull,
    /// Both cells were non-`NULL`, but their typed values differed.
    ValueMismatch {
        /// Arrow `DataType` label (for example `"Int32"`, `"Utf8"`, `"Decimal128(18, 4)"`).
        data_type: String,
    },
}

impl fmt::Display for CellMismatchReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ExpectedNullFoundValue => f.write_str("expected NULL, actual non-NULL"),
            Self::ExpectedValueFoundNull => f.write_str("expected non-NULL, actual NULL"),
            Self::ValueMismatch { data_type } => {
                write!(f, "typed value mismatch ({data_type})")
            }
        }
    }
}

/// Location and data-safe reason for a single cell mismatch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CellMismatch {
    /// Zero-based logical row index (post-sort when [`CompareOrder::SortByKeys`] is used).
    pub row_idx: usize,
    /// Name of the column where the mismatch occurred.
    pub column_name: String,
    /// Data-safe reason (never includes raw cell values).
    pub reason: CellMismatchReason,
}

impl fmt::Display for CellMismatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "row {}, column `{}`: {}",
            self.row_idx, self.column_name, self.reason
        )
    }
}

/// Structured, data-safe difference returned by [`compare_batches`] and [`compare_batch_slices`].
///
/// Neither `Display` nor `Debug` ever exposes raw row or cell values (ADR 0009).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum OracleDiff {
    /// One batch slice was empty while the other contained at least one batch with a schema.
    #[error("missing schema on {side} side: slice contains zero batches")]
    MissingSliceSchema {
        /// Which side (`"expected"` or `"actual"`) had no batches.
        side: &'static str,
    },

    /// Batches within a multi-batch slice did not share an identical schema.
    #[error("inconsistent batch schema in {side} slice at batch {batch_idx}: {reason}")]
    InconsistentSliceSchema {
        /// Which side (`"expected"` or `"actual"`) had inconsistent batch schemas.
        side: &'static str,
        /// Zero-based index of the diverging batch within the slice.
        batch_idx: usize,
        /// Data-safe schema mismatch description.
        reason: String,
    },

    /// Expected and actual schemas had different column counts.
    #[error("schema column count mismatch: expected {expected}, actual {actual}")]
    ColumnCountMismatch {
        /// Column count in the expected schema.
        expected: usize,
        /// Column count in the actual schema.
        actual: usize,
    },

    /// Expected and actual schemas differed at a specific column.
    #[error("schema mismatch at column {column_idx} (`{column_name}`): {reason}")]
    SchemaMismatch {
        /// Zero-based column ordinal.
        column_idx: usize,
        /// Expected column name.
        column_name: String,
        /// Structural description of the schema difference.
        reason: String,
    },

    /// A sort key requested via [`CompareOrder::SortByKeys`] did not exist in the schema.
    #[error("unknown sort key column `{column_name}`")]
    UnknownSortKey {
        /// Missing column name.
        column_name: String,
    },

    /// Expected and actual row counts differed.
    #[error("row count mismatch: expected {expected}, actual {actual}")]
    RowCountMismatch {
        /// Total rows in expected batch(es).
        expected: usize,
        /// Total rows in actual batch(es).
        actual: usize,
    },

    /// A column uses an Arrow [`DataType`] outside unbak's canonical logical type set.
    #[error("unsupported Arrow data type at column `{column_name}`: {data_type}")]
    UnsupportedDataType {
        /// Column name.
        column_name: String,
        /// Arrow `DataType` debug representation.
        data_type: String,
    },

    /// One or more cells differed in NULL state or typed value.
    #[error(
        "{total_mismatches} cell mismatch(es); first at row {}, column `{}`: {}",
        first.row_idx,
        first.column_name,
        first.reason
    )]
    CellMismatch {
        /// Total number of mismatched cells found across the comparison.
        total_mismatches: usize,
        /// First mismatched cell encountered.
        first: CellMismatch,
        /// Bounded sample (up to 32) of cell mismatches.
        mismatches: Vec<CellMismatch>,
    },
}

/// Compare two Arrow [`RecordBatch`]es for exact schema, row count, NULL bitmap, and typed cell
/// equality.
///
/// # Errors
/// Returns [`OracleDiff`] describing the first structural difference or all cell mismatch
/// coordinates (never raw cell values).
pub fn compare_batches(expected: &RecordBatch, actual: &RecordBatch) -> Result<(), OracleDiff> {
    compare_batch_slices(
        std::slice::from_ref(expected),
        std::slice::from_ref(actual),
        CompareOrder::Exact,
    )
}

/// Compare two slices of Arrow [`RecordBatch`]es across arbitrary batch boundaries, either in
/// exact positional order or sorted stably by one or more key columns.
///
/// # Errors
/// Returns [`OracleDiff`] if schemas, row counts, NULL bitmaps, or typed cell values differ.
pub fn compare_batch_slices(
    expected: &[RecordBatch],
    actual: &[RecordBatch],
    order: CompareOrder<'_>,
) -> Result<(), OracleDiff> {
    if expected.is_empty() && actual.is_empty() {
        return Ok(());
    }

    let expected_schema = match expected.first() {
        Some(batch) => batch.schema(),
        None => {
            let actual_rows = total_rows(actual);
            if actual_rows > 0 {
                return Err(OracleDiff::RowCountMismatch {
                    expected: 0,
                    actual: actual_rows,
                });
            }
            return Err(OracleDiff::MissingSliceSchema { side: "expected" });
        }
    };

    let actual_schema = match actual.first() {
        Some(batch) => batch.schema(),
        None => {
            let expected_rows = total_rows(expected);
            if expected_rows > 0 {
                return Err(OracleDiff::RowCountMismatch {
                    expected: expected_rows,
                    actual: 0,
                });
            }
            return Err(OracleDiff::MissingSliceSchema { side: "actual" });
        }
    };

    validate_slice_schemas("expected", expected_schema.as_ref(), expected)?;
    validate_slice_schemas("actual", actual_schema.as_ref(), actual)?;
    compare_schemas(expected_schema.as_ref(), actual_schema.as_ref())?;

    for field in expected_schema.fields() {
        ensure_supported_type(field)?;
    }

    let expected_rows = total_rows(expected);
    let actual_rows = total_rows(actual);
    if expected_rows != actual_rows {
        return Err(OracleDiff::RowCountMismatch {
            expected: expected_rows,
            actual: actual_rows,
        });
    }

    let mut expected_coords = build_row_coords(expected, expected_rows);
    let mut actual_coords = build_row_coords(actual, actual_rows);

    if let CompareOrder::SortByKeys(keys) = order
        && !keys.is_empty()
    {
        let key_indices = resolve_key_indices(expected_schema.as_ref(), keys)?;
        expected_coords.sort_by(|&a, &b| compare_rows_by_keys(expected, a, b, &key_indices));
        actual_coords.sort_by(|&a, &b| compare_rows_by_keys(actual, a, b, &key_indices));
    }

    let mut total_mismatches: usize = 0;
    let mut reported: Vec<CellMismatch> = Vec::new();

    for logical_row in 0..expected_rows {
        let (exp_b, exp_r) = expected_coords[logical_row];
        let (act_b, act_r) = actual_coords[logical_row];

        let exp_batch = &expected[exp_b];
        let act_batch = &actual[act_b];

        for (col_idx, field) in expected_schema.fields().iter().enumerate() {
            let exp_col = exp_batch.column(col_idx).as_ref();
            let act_col = act_batch.column(col_idx).as_ref();
            if let Some(reason) = compare_cell(exp_col, exp_r, act_col, act_r, field)? {
                total_mismatches += 1;
                if reported.len() < MAX_REPORTED_MISMATCHES {
                    reported.push(CellMismatch {
                        row_idx: logical_row,
                        column_name: field.name().clone(),
                        reason,
                    });
                }
            }
        }
    }

    if let Some(first) = reported.first().cloned() {
        return Err(OracleDiff::CellMismatch {
            total_mismatches,
            first,
            mismatches: reported,
        });
    }

    Ok(())
}

fn total_rows(batches: &[RecordBatch]) -> usize {
    batches.iter().map(RecordBatch::num_rows).sum()
}

fn build_row_coords(batches: &[RecordBatch], capacity: usize) -> Vec<(usize, usize)> {
    let mut coords = Vec::with_capacity(capacity);
    for (batch_idx, batch) in batches.iter().enumerate() {
        for row_idx in 0..batch.num_rows() {
            coords.push((batch_idx, row_idx));
        }
    }
    coords
}

fn validate_slice_schemas(
    side: &'static str,
    first_schema: &Schema,
    batches: &[RecordBatch],
) -> Result<(), OracleDiff> {
    for (batch_idx, batch) in batches.iter().enumerate().skip(1) {
        if let Err(err) = compare_schemas(first_schema, batch.schema().as_ref()) {
            return Err(OracleDiff::InconsistentSliceSchema {
                side,
                batch_idx,
                reason: err.to_string(),
            });
        }
    }
    Ok(())
}

fn compare_schemas(expected: &Schema, actual: &Schema) -> Result<(), OracleDiff> {
    if expected.fields().len() != actual.fields().len() {
        return Err(OracleDiff::ColumnCountMismatch {
            expected: expected.fields().len(),
            actual: actual.fields().len(),
        });
    }

    for (idx, (exp_field, act_field)) in expected
        .fields()
        .iter()
        .zip(actual.fields().iter())
        .enumerate()
    {
        if exp_field.name() != act_field.name() {
            return Err(OracleDiff::SchemaMismatch {
                column_idx: idx,
                column_name: exp_field.name().clone(),
                reason: format!(
                    "field name mismatch: expected `{}`, actual `{}`",
                    exp_field.name(),
                    act_field.name()
                ),
            });
        }

        if exp_field.is_nullable() != act_field.is_nullable() {
            return Err(OracleDiff::SchemaMismatch {
                column_idx: idx,
                column_name: exp_field.name().clone(),
                reason: format!(
                    "nullability mismatch: expected {}, actual {}",
                    exp_field.is_nullable(),
                    act_field.is_nullable()
                ),
            });
        }

        if exp_field.data_type() != act_field.data_type() {
            return Err(OracleDiff::SchemaMismatch {
                column_idx: idx,
                column_name: exp_field.name().clone(),
                reason: format!(
                    "data type mismatch: expected {:?}, actual {:?}",
                    exp_field.data_type(),
                    act_field.data_type()
                ),
            });
        }

        let exp_logical = exp_field.metadata().get(LOGICAL_TYPE_METADATA_KEY);
        let act_logical = act_field.metadata().get(LOGICAL_TYPE_METADATA_KEY);
        if exp_logical != act_logical {
            return Err(OracleDiff::SchemaMismatch {
                column_idx: idx,
                column_name: exp_field.name().clone(),
                reason: format!(
                    "metadata `{LOGICAL_TYPE_METADATA_KEY}` mismatch: expected {exp_logical:?}, actual {act_logical:?}"
                ),
            });
        }
    }

    Ok(())
}

fn ensure_supported_type(field: &Field) -> Result<(), OracleDiff> {
    let supported = matches!(
        field.data_type(),
        DataType::Boolean
            | DataType::Int8
            | DataType::Int16
            | DataType::Int32
            | DataType::Int64
            | DataType::UInt8
            | DataType::Float32
            | DataType::Float64
            | DataType::Decimal128(_, _)
            | DataType::Utf8
            | DataType::LargeUtf8
            | DataType::Binary
            | DataType::LargeBinary
            | DataType::FixedSizeBinary(_)
            | DataType::Date32
            | DataType::Time64(TimeUnit::Nanosecond)
            | DataType::Timestamp(TimeUnit::Microsecond | TimeUnit::Nanosecond, None)
    );
    if !supported {
        return Err(OracleDiff::UnsupportedDataType {
            column_name: field.name().clone(),
            data_type: format!("{:?}", field.data_type()),
        });
    }
    Ok(())
}

fn resolve_key_indices(schema: &Schema, keys: &[&str]) -> Result<Vec<usize>, OracleDiff> {
    let mut indices = Vec::with_capacity(keys.len());
    for &key in keys {
        let idx = schema
            .index_of(key)
            .map_err(|_| OracleDiff::UnknownSortKey {
                column_name: key.to_owned(),
            })?;
        indices.push(idx);
    }
    Ok(indices)
}

fn compare_rows_by_keys(
    batches: &[RecordBatch],
    a: (usize, usize),
    b: (usize, usize),
    key_indices: &[usize],
) -> Ordering {
    let batch_a = &batches[a.0];
    let batch_b = &batches[b.0];
    for &col_idx in key_indices {
        let col_a = batch_a.column(col_idx).as_ref();
        let col_b = batch_b.column(col_idx).as_ref();
        let ord = compare_cell_order(col_a, a.1, col_b, b.1);
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

fn compare_cell(
    expected: &dyn Array,
    exp_row: usize,
    actual: &dyn Array,
    act_row: usize,
    field: &Field,
) -> Result<Option<CellMismatchReason>, OracleDiff> {
    match (expected.is_null(exp_row), actual.is_null(act_row)) {
        (true, true) => return Ok(None),
        (true, false) => return Ok(Some(CellMismatchReason::ExpectedNullFoundValue)),
        (false, true) => return Ok(Some(CellMismatchReason::ExpectedValueFoundNull)),
        (false, false) => {}
    }

    let equal = match field.data_type() {
        DataType::Boolean => downcast_eq::<BooleanArray>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::Int8 => downcast_eq::<Int8Array>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::Int16 => downcast_eq::<Int16Array>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::Int32 => downcast_eq::<Int32Array>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::Int64 => downcast_eq::<Int64Array>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::UInt8 => downcast_eq::<UInt8Array>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::Float32 => downcast_eq::<Float32Array>(expected, actual, |a, b| {
            let x = a.value(exp_row);
            let y = b.value(act_row);
            x.to_bits() == y.to_bits() || (x.is_nan() && y.is_nan())
        }),
        DataType::Float64 => downcast_eq::<Float64Array>(expected, actual, |a, b| {
            let x = a.value(exp_row);
            let y = b.value(act_row);
            x.to_bits() == y.to_bits() || (x.is_nan() && y.is_nan())
        }),
        DataType::Decimal128(_, _) => downcast_eq::<Decimal128Array>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::Utf8 => downcast_eq::<StringArray>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::LargeUtf8 => downcast_eq::<LargeStringArray>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::Binary => downcast_eq::<BinaryArray>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::LargeBinary => downcast_eq::<LargeBinaryArray>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::FixedSizeBinary(_) => {
            downcast_eq::<FixedSizeBinaryArray>(expected, actual, |a, b| {
                a.value(exp_row) == b.value(act_row)
            })
        }
        DataType::Date32 => downcast_eq::<Date32Array>(expected, actual, |a, b| {
            a.value(exp_row) == b.value(act_row)
        }),
        DataType::Time64(TimeUnit::Nanosecond) => {
            downcast_eq::<Time64NanosecondArray>(expected, actual, |a, b| {
                a.value(exp_row) == b.value(act_row)
            })
        }
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            downcast_eq::<TimestampMicrosecondArray>(expected, actual, |a, b| {
                a.value(exp_row) == b.value(act_row)
            })
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            downcast_eq::<TimestampNanosecondArray>(expected, actual, |a, b| {
                a.value(exp_row) == b.value(act_row)
            })
        }
        other => {
            return Err(OracleDiff::UnsupportedDataType {
                column_name: field.name().clone(),
                data_type: format!("{other:?}"),
            });
        }
    };

    match equal {
        Some(true) => Ok(None),
        Some(false) => Ok(Some(CellMismatchReason::ValueMismatch {
            data_type: format!("{:?}", field.data_type()),
        })),
        None => Err(OracleDiff::UnsupportedDataType {
            column_name: field.name().clone(),
            data_type: format!("{:?}", field.data_type()),
        }),
    }
}

fn downcast_eq<T: Array + 'static>(
    expected: &dyn Array,
    actual: &dyn Array,
    cmp: impl FnOnce(&T, &T) -> bool,
) -> Option<bool> {
    let a = expected.as_any().downcast_ref::<T>()?;
    let b = actual.as_any().downcast_ref::<T>()?;
    Some(cmp(a, b))
}

fn compare_cell_order(a: &dyn Array, row_a: usize, b: &dyn Array, row_b: usize) -> Ordering {
    match (a.is_null(row_a), b.is_null(row_b)) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Less,
        (false, true) => return Ordering::Greater,
        (false, false) => {}
    }

    match a.data_type() {
        DataType::Boolean => {
            downcast_ord::<BooleanArray>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::Int8 => {
            downcast_ord::<Int8Array>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::Int16 => {
            downcast_ord::<Int16Array>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::Int32 => {
            downcast_ord::<Int32Array>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::Int64 => {
            downcast_ord::<Int64Array>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::UInt8 => {
            downcast_ord::<UInt8Array>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::Float32 => downcast_ord::<Float32Array>(a, b, |x, y| {
            let va = x.value(row_a);
            let vb = y.value(row_b);
            if va.is_nan() && vb.is_nan() {
                Ordering::Equal
            } else {
                va.total_cmp(&vb)
            }
        }),
        DataType::Float64 => downcast_ord::<Float64Array>(a, b, |x, y| {
            let va = x.value(row_a);
            let vb = y.value(row_b);
            if va.is_nan() && vb.is_nan() {
                Ordering::Equal
            } else {
                va.total_cmp(&vb)
            }
        }),
        DataType::Decimal128(_, _) => {
            downcast_ord::<Decimal128Array>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::Utf8 => {
            downcast_ord::<StringArray>(a, b, |x, y| x.value(row_a).cmp(y.value(row_b)))
        }
        DataType::LargeUtf8 => {
            downcast_ord::<LargeStringArray>(a, b, |x, y| x.value(row_a).cmp(y.value(row_b)))
        }
        DataType::Binary => {
            downcast_ord::<BinaryArray>(a, b, |x, y| x.value(row_a).cmp(y.value(row_b)))
        }
        DataType::LargeBinary => {
            downcast_ord::<LargeBinaryArray>(a, b, |x, y| x.value(row_a).cmp(y.value(row_b)))
        }
        DataType::FixedSizeBinary(_) => {
            downcast_ord::<FixedSizeBinaryArray>(a, b, |x, y| x.value(row_a).cmp(y.value(row_b)))
        }
        DataType::Date32 => {
            downcast_ord::<Date32Array>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::Time64(TimeUnit::Nanosecond) => {
            downcast_ord::<Time64NanosecondArray>(a, b, |x, y| x.value(row_a).cmp(&y.value(row_b)))
        }
        DataType::Timestamp(TimeUnit::Microsecond, None) => {
            downcast_ord::<TimestampMicrosecondArray>(a, b, |x, y| {
                x.value(row_a).cmp(&y.value(row_b))
            })
        }
        DataType::Timestamp(TimeUnit::Nanosecond, None) => {
            downcast_ord::<TimestampNanosecondArray>(a, b, |x, y| {
                x.value(row_a).cmp(&y.value(row_b))
            })
        }
        _ => Ordering::Equal,
    }
}

fn downcast_ord<T: Array + 'static>(
    a: &dyn Array,
    b: &dyn Array,
    cmp: impl FnOnce(&T, &T) -> Ordering,
) -> Ordering {
    match (
        a.as_any().downcast_ref::<T>(),
        b.as_any().downcast_ref::<T>(),
    ) {
        (Some(x), Some(y)) => cmp(x, y),
        _ => Ordering::Equal,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use arrow_array::ArrayRef;
    use arrow_schema::Schema;
    use unbak_types::LogicalType;

    fn make_all_types_batch() -> RecordBatch {
        let fields = vec![
            LogicalType::Boolean.to_arrow_field("b", true).expect("b"),
            LogicalType::Int8.to_arrow_field("i8", true).expect("i8"),
            LogicalType::Int16.to_arrow_field("i16", true).expect("i16"),
            LogicalType::Int32.to_arrow_field("i32", true).expect("i32"),
            LogicalType::Int64.to_arrow_field("i64", true).expect("i64"),
            LogicalType::UInt8.to_arrow_field("u8", true).expect("u8"),
            LogicalType::Float32
                .to_arrow_field("f32", true)
                .expect("f32"),
            LogicalType::Float64
                .to_arrow_field("f64", true)
                .expect("f64"),
            LogicalType::decimal(10, 2)
                .expect("dec")
                .to_arrow_field("dec", true)
                .expect("dec field"),
            LogicalType::Utf8.to_arrow_field("s", true).expect("s"),
            LogicalType::LargeUtf8
                .to_arrow_field("ls", true)
                .expect("ls"),
            LogicalType::Binary
                .to_arrow_field("bin", true)
                .expect("bin"),
            LogicalType::LargeBinary
                .to_arrow_field("lbin", true)
                .expect("lbin"),
            LogicalType::FixedSizeBinary(4)
                .to_arrow_field("fbin", true)
                .expect("fbin"),
            LogicalType::Uuid
                .to_arrow_field("uuid", true)
                .expect("uuid"),
            LogicalType::Date32.to_arrow_field("d", true).expect("d"),
            LogicalType::Time64Nanosecond
                .to_arrow_field("t", true)
                .expect("t"),
            LogicalType::TimestampMicrosecond
                .to_arrow_field("ts_us", true)
                .expect("ts_us"),
            LogicalType::TimestampNanosecond
                .to_arrow_field("ts_ns", true)
                .expect("ts_ns"),
        ];
        let schema = Arc::new(Schema::new(fields));

        let dec = Decimal128Array::from(vec![Some(12345), None])
            .with_precision_and_scale(10, 2)
            .expect("dec array");
        let fbin = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
            [Some([1_u8, 2, 3, 4].as_slice()), None].into_iter(),
            4,
        )
        .expect("fbin array");
        let uuid = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
            [Some([0xAB_u8; 16].as_slice()), None].into_iter(),
            16,
        )
        .expect("uuid array");

        let cols: Vec<ArrayRef> = vec![
            Arc::new(BooleanArray::from(vec![Some(true), None])),
            Arc::new(Int8Array::from(vec![Some(-7), None])),
            Arc::new(Int16Array::from(vec![Some(300), None])),
            Arc::new(Int32Array::from(vec![Some(42), None])),
            Arc::new(Int64Array::from(vec![Some(-999_999), None])),
            Arc::new(UInt8Array::from(vec![Some(255), None])),
            Arc::new(Float32Array::from(vec![Some(f32::NAN), Some(-0.0)])),
            Arc::new(Float64Array::from(vec![Some(f64::NAN), Some(1.5)])),
            Arc::new(dec),
            Arc::new(StringArray::from(vec![Some("alpha"), None])),
            Arc::new(LargeStringArray::from(vec![Some("large-alpha"), None])),
            Arc::new(BinaryArray::from(vec![Some(b"\x01\x02".as_slice()), None])),
            Arc::new(LargeBinaryArray::from(vec![
                Some(b"\xFF\x00".as_slice()),
                None,
            ])),
            Arc::new(fbin),
            Arc::new(uuid),
            Arc::new(Date32Array::from(vec![Some(100), None])),
            Arc::new(Time64NanosecondArray::from(vec![Some(123_456_789), None])),
            Arc::new(TimestampMicrosecondArray::from(vec![Some(1_000_000), None])),
            Arc::new(TimestampNanosecondArray::from(vec![
                Some(1_000_000_001),
                None,
            ])),
        ];

        RecordBatch::try_new(schema, cols).expect("valid all-types batch")
    }

    #[test]
    fn compare_batches_accepts_identical_batches_across_all_canonical_types() {
        let a = make_all_types_batch();
        let b = make_all_types_batch();
        compare_batches(&a, &b).expect("identical batches including NaN must match");
    }

    #[test]
    fn compare_batches_detects_signed_zero_float_bit_difference() {
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Float32.to_arrow_field("x", false).expect("f"),
        ]));
        let neg = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Float32Array::from(vec![-0.0_f32]))],
        )
        .expect("neg");
        let pos = RecordBatch::try_new(schema, vec![Arc::new(Float32Array::from(vec![0.0_f32]))])
            .expect("pos");

        let diff = compare_batches(&neg, &pos).expect_err("-0.0 vs +0.0 must differ");
        assert!(matches!(diff, OracleDiff::CellMismatch { .. }));
    }

    #[test]
    fn compare_batches_detects_schema_and_logical_metadata_mismatches() {
        let uuid_schema = Arc::new(Schema::new(vec![
            LogicalType::Uuid.to_arrow_field("id", false).expect("uuid"),
        ]));
        let bin16_schema = Arc::new(Schema::new(vec![
            LogicalType::FixedSizeBinary(16)
                .to_arrow_field("id", false)
                .expect("bin16"),
        ]));
        let raw = FixedSizeBinaryArray::try_from_iter([[0_u8; 16]].into_iter()).expect("raw");
        let uuid_batch =
            RecordBatch::try_new(uuid_schema, vec![Arc::new(raw.clone())]).expect("uuid batch");
        let bin16_batch =
            RecordBatch::try_new(bin16_schema, vec![Arc::new(raw)]).expect("bin16 batch");

        let err = compare_batches(&uuid_batch, &bin16_batch)
            .expect_err("Uuid vs FixedSizeBinary(16) metadata mismatch must fail");
        assert!(matches!(err, OracleDiff::SchemaMismatch { .. }));
        assert!(err.to_string().contains(LOGICAL_TYPE_METADATA_KEY));
    }

    #[test]
    fn compare_batches_detects_row_count_null_and_value_mismatches_without_leaking_values() {
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", false).expect("id"),
            LogicalType::Utf8.to_arrow_field("ssn", true).expect("ssn"),
        ]));

        let sentinel_a = "900-99-SECRET-ALPHA";
        let sentinel_b = "900-99-SECRET-BRAVO";

        let batch_expected = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec![Some(sentinel_a), None])),
            ],
        )
        .expect("expected");

        // 1. Row count mismatch
        let batch_short = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![1])),
                Arc::new(StringArray::from(vec![Some(sentinel_a)])),
            ],
        )
        .expect("short");
        assert!(matches!(
            compare_batches(&batch_expected, &batch_short),
            Err(OracleDiff::RowCountMismatch {
                expected: 2,
                actual: 1
            })
        ));

        // 2. Value mismatch + NULL mismatch
        let batch_mutated = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int32Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec![Some(sentinel_b), Some(sentinel_b)])),
            ],
        )
        .expect("mutated");

        let diff = compare_batches(&batch_expected, &batch_mutated).expect_err("must mismatch");
        let rendered_display = format!("{diff}");
        let rendered_debug = format!("{diff:?}");

        assert!(!rendered_display.contains(sentinel_a));
        assert!(!rendered_display.contains(sentinel_b));
        assert!(!rendered_debug.contains(sentinel_a));
        assert!(!rendered_debug.contains(sentinel_b));
        assert!(rendered_display.contains("row 0"));
        assert!(rendered_display.contains("ssn"));

        match diff {
            OracleDiff::CellMismatch {
                total_mismatches,
                mismatches,
                ..
            } => {
                assert_eq!(total_mismatches, 2);
                assert_eq!(mismatches[0].row_idx, 0);
                assert_eq!(mismatches[0].column_name, "ssn");
                assert!(matches!(
                    mismatches[0].reason,
                    CellMismatchReason::ValueMismatch { .. }
                ));
                assert_eq!(mismatches[1].row_idx, 1);
                assert_eq!(mismatches[1].column_name, "ssn");
                assert_eq!(
                    mismatches[1].reason,
                    CellMismatchReason::ExpectedNullFoundValue
                );
            }
            other => panic!("expected CellMismatch, got {other:?}"),
        }
    }

    #[test]
    fn compare_batch_slices_supports_chunk_boundaries_and_sort_by_keys() {
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", false).expect("id"),
            LogicalType::Utf8
                .to_arrow_field("label", true)
                .expect("label"),
        ]));

        let single = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![1, 2, 3])),
                Arc::new(StringArray::from(vec![Some("a"), Some("b"), Some("c")])),
            ],
        )
        .expect("single");

        let chunk_1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![3, 1])),
                Arc::new(StringArray::from(vec![Some("c"), Some("a")])),
            ],
        )
        .expect("chunk 1");

        let chunk_2 = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int32Array::from(vec![2])),
                Arc::new(StringArray::from(vec![Some("b")])),
            ],
        )
        .expect("chunk 2");

        // Positional order fails because rows are out of order.
        assert!(matches!(
            compare_batch_slices(
                std::slice::from_ref(&single),
                &[chunk_1.clone(), chunk_2.clone()],
                CompareOrder::Exact
            ),
            Err(OracleDiff::CellMismatch { .. })
        ));

        // Key-ordered comparison across differing chunk sizes succeeds.
        compare_batch_slices(
            &[single],
            &[chunk_1, chunk_2],
            CompareOrder::SortByKeys(&["id"]),
        )
        .expect("sorted multi-batch slices must match");
    }

    #[test]
    fn compare_batches_detects_column_count_name_nullability_type_and_unknown_sort_key() {
        let s1 = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", false).expect("id"),
        ]));
        let s2 = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", false).expect("id"),
            LogicalType::Int32
                .to_arrow_field("extra", true)
                .expect("extra"),
        ]));
        let s_name = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("pk", false).expect("pk"),
        ]));
        let s_null = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", true).expect("id"),
        ]));
        let s_type = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
        ]));

        let b1 = RecordBatch::try_new(s1, vec![Arc::new(Int32Array::from(vec![1]))]).expect("b1");
        let b2 = RecordBatch::try_new(
            s2,
            vec![
                Arc::new(Int32Array::from(vec![1])),
                Arc::new(Int32Array::from(vec![Some(2)])),
            ],
        )
        .expect("b2");
        let b_name =
            RecordBatch::try_new(s_name, vec![Arc::new(Int32Array::from(vec![1]))]).expect("bn");
        let b_null =
            RecordBatch::try_new(s_null, vec![Arc::new(Int32Array::from(vec![1]))]).expect("bnu");
        let b_type =
            RecordBatch::try_new(s_type, vec![Arc::new(Int64Array::from(vec![1]))]).expect("bt");

        assert!(matches!(
            compare_batches(&b1, &b2),
            Err(OracleDiff::ColumnCountMismatch {
                expected: 1,
                actual: 2
            })
        ));
        assert!(matches!(
            compare_batches(&b1, &b_name),
            Err(OracleDiff::SchemaMismatch { column_idx: 0, .. })
        ));
        assert!(matches!(
            compare_batches(&b1, &b_null),
            Err(OracleDiff::SchemaMismatch { column_idx: 0, .. })
        ));
        assert!(matches!(
            compare_batches(&b1, &b_type),
            Err(OracleDiff::SchemaMismatch { column_idx: 0, .. })
        ));
        assert!(matches!(
            compare_batch_slices(
                std::slice::from_ref(&b1),
                std::slice::from_ref(&b1),
                CompareOrder::SortByKeys(&["nonexistent"])
            ),
            Err(OracleDiff::UnknownSortKey { .. })
        ));
    }

    #[test]
    fn compare_batch_slices_covers_empty_inconsistent_unsupported_null_direction_and_cap() {
        // 1. Both empty -> Ok.
        compare_batch_slices(&[], &[], CompareOrder::Exact).expect("both empty ok");

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", true).expect("id"),
        ]));
        let empty_batch = RecordBatch::new_empty(Arc::clone(&schema));
        let one_row = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int32Array::from(vec![Some(1)]))],
        )
        .expect("one row");
        let null_row = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int32Array::from(vec![None]))],
        )
        .expect("null row");

        // 2. Empty vs non-empty (rows vs empty-schema).
        assert!(matches!(
            compare_batch_slices(&[], std::slice::from_ref(&one_row), CompareOrder::Exact),
            Err(OracleDiff::RowCountMismatch {
                expected: 0,
                actual: 1
            })
        ));
        assert!(matches!(
            compare_batch_slices(&[], std::slice::from_ref(&empty_batch), CompareOrder::Exact),
            Err(OracleDiff::MissingSliceSchema { side: "expected" })
        ));
        assert!(matches!(
            compare_batch_slices(std::slice::from_ref(&one_row), &[], CompareOrder::Exact),
            Err(OracleDiff::RowCountMismatch {
                expected: 1,
                actual: 0
            })
        ));
        assert!(matches!(
            compare_batch_slices(std::slice::from_ref(&empty_batch), &[], CompareOrder::Exact),
            Err(OracleDiff::MissingSliceSchema { side: "actual" })
        ));

        // 3. Inconsistent slice schema.
        let other_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", true).expect("id"),
        ]));
        let other_batch = RecordBatch::new_empty(other_schema);
        assert!(matches!(
            compare_batch_slices(
                &[empty_batch.clone(), other_batch],
                &[empty_batch],
                CompareOrder::Exact
            ),
            Err(OracleDiff::InconsistentSliceSchema {
                side: "expected",
                batch_idx: 1,
                ..
            })
        ));

        // 4. Unsupported Arrow DataType (Float16).
        let f16_schema = Arc::new(Schema::new(vec![Field::new("h", DataType::Float16, true)]));
        let f16_batch = RecordBatch::new_empty(f16_schema);
        assert!(matches!(
            compare_batches(&f16_batch, &f16_batch),
            Err(OracleDiff::UnsupportedDataType { .. })
        ));

        // 5. ExpectedValueFoundNull + CellMismatch & CellMismatchReason Display.
        let diff = compare_batches(&one_row, &null_row).expect_err("value vs null");
        match diff {
            OracleDiff::CellMismatch { first, .. } => {
                assert_eq!(first.reason, CellMismatchReason::ExpectedValueFoundNull);
                assert!(first.to_string().contains("expected non-NULL, actual NULL"));
            }
            other => panic!("unexpected diff: {other:?}"),
        }
        assert!(
            CellMismatchReason::ExpectedNullFoundValue
                .to_string()
                .contains("expected NULL, actual non-NULL")
        );

        // 6. > MAX_REPORTED_MISMATCHES caps reported vec at 32 while counting total_mismatches.
        let exp_many = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int32Array::from(
                (0..40).map(Some).collect::<Vec<_>>(),
            ))],
        )
        .expect("exp many");
        let act_many = RecordBatch::try_new(
            schema,
            vec![Arc::new(Int32Array::from(
                (100..140).map(Some).collect::<Vec<_>>(),
            ))],
        )
        .expect("act many");
        match compare_batches(&exp_many, &act_many).expect_err("40 mismatches") {
            OracleDiff::CellMismatch {
                total_mismatches,
                mismatches,
                ..
            } => {
                assert_eq!(total_mismatches, 40);
                assert_eq!(mismatches.len(), MAX_REPORTED_MISMATCHES);
            }
            other => panic!("unexpected diff: {other:?}"),
        }
    }

    #[test]
    fn sort_by_keys_orders_every_canonical_arrow_type_including_nulls_and_nans() {
        let fields = vec![
            LogicalType::Boolean.to_arrow_field("b", true).expect("b"),
            LogicalType::Int8.to_arrow_field("i8", true).expect("i8"),
            LogicalType::Int16.to_arrow_field("i16", true).expect("i16"),
            LogicalType::Int32.to_arrow_field("i32", true).expect("i32"),
            LogicalType::Int64.to_arrow_field("i64", true).expect("i64"),
            LogicalType::UInt8.to_arrow_field("u8", true).expect("u8"),
            LogicalType::Float32
                .to_arrow_field("f32", true)
                .expect("f32"),
            LogicalType::Float64
                .to_arrow_field("f64", true)
                .expect("f64"),
            LogicalType::decimal(10, 2)
                .expect("dec")
                .to_arrow_field("dec", true)
                .expect("dec field"),
            LogicalType::Utf8.to_arrow_field("s", true).expect("s"),
            LogicalType::LargeUtf8
                .to_arrow_field("ls", true)
                .expect("ls"),
            LogicalType::Binary
                .to_arrow_field("bin", true)
                .expect("bin"),
            LogicalType::LargeBinary
                .to_arrow_field("lbin", true)
                .expect("lbin"),
            LogicalType::FixedSizeBinary(2)
                .to_arrow_field("fbin", true)
                .expect("fbin"),
            LogicalType::Date32.to_arrow_field("d", true).expect("d"),
            LogicalType::Time64Nanosecond
                .to_arrow_field("t", true)
                .expect("t"),
            LogicalType::TimestampMicrosecond
                .to_arrow_field("ts_us", true)
                .expect("ts_us"),
            LogicalType::TimestampNanosecond
                .to_arrow_field("ts_ns", true)
                .expect("ts_ns"),
        ];
        let schema = Arc::new(Schema::new(fields));

        let build = |rev: bool| -> RecordBatch {
            let idx = if rev { [3, 2, 1, 0] } else { [0, 1, 2, 3] };
            let pick = |arr: [Option<i32>; 4]| idx.map(|i| arr[i]).to_vec();
            let dec =
                Decimal128Array::from(idx.map(|i| [None, Some(10), Some(20), None][i]).to_vec())
                    .with_precision_and_scale(10, 2)
                    .expect("dec");
            let fbin_vals: [Option<&[u8]>; 4] = [None, Some(b"aa"), Some(b"bb"), None];
            let fbin = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                idx.into_iter().map(|i| fbin_vals[i]),
                2,
            )
            .expect("fbin");

            let cols: Vec<ArrayRef> = vec![
                Arc::new(BooleanArray::from(
                    idx.map(|i| [None, Some(false), Some(true), None][i])
                        .to_vec(),
                )),
                Arc::new(Int8Array::from(
                    idx.map(|i| [None, Some(-1), Some(2), None][i]).to_vec(),
                )),
                Arc::new(Int16Array::from(
                    idx.map(|i| [None, Some(10), Some(20), None][i]).to_vec(),
                )),
                Arc::new(Int32Array::from(pick([None, Some(1), Some(2), None]))),
                Arc::new(Int64Array::from(
                    idx.map(|i| [None, Some(100), Some(200), None][i]).to_vec(),
                )),
                Arc::new(UInt8Array::from(
                    idx.map(|i| [None, Some(1), Some(2), None][i]).to_vec(),
                )),
                Arc::new(Float32Array::from(
                    idx.map(|i| [Some(f32::NAN), Some(1.0), Some(2.0), Some(f32::NAN)][i])
                        .to_vec(),
                )),
                Arc::new(Float64Array::from(
                    idx.map(|i| [Some(f64::NAN), Some(1.0), Some(2.0), Some(f64::NAN)][i])
                        .to_vec(),
                )),
                Arc::new(dec),
                Arc::new(StringArray::from(
                    idx.map(|i| [None, Some("a"), Some("b"), None][i]).to_vec(),
                )),
                Arc::new(LargeStringArray::from(
                    idx.map(|i| [None, Some("la"), Some("lb"), None][i])
                        .to_vec(),
                )),
                Arc::new(BinaryArray::from(
                    idx.map(|i| [None, Some(b"x".as_slice()), Some(b"y".as_slice()), None][i])
                        .to_vec(),
                )),
                Arc::new(LargeBinaryArray::from(
                    idx.map(|i| [None, Some(b"lx".as_slice()), Some(b"ly".as_slice()), None][i])
                        .to_vec(),
                )),
                Arc::new(fbin),
                Arc::new(Date32Array::from(pick([None, Some(10), Some(20), None]))),
                Arc::new(Time64NanosecondArray::from(
                    idx.map(|i| [None, Some(10), Some(20), None][i]).to_vec(),
                )),
                Arc::new(TimestampMicrosecondArray::from(
                    idx.map(|i| [None, Some(10), Some(20), None][i]).to_vec(),
                )),
                Arc::new(TimestampNanosecondArray::from(
                    idx.map(|i| [None, Some(10), Some(20), None][i]).to_vec(),
                )),
            ];
            RecordBatch::try_new(Arc::clone(&schema), cols).expect("batch")
        };

        let forward = build(false);
        let reversed = build(true);

        // Sorting by each column type exercises every compare_cell_order arm, NULL ordering, NaN equality, and tie-breaking.
        for key in [
            "b", "i8", "i16", "i32", "i64", "u8", "f32", "f64", "dec", "s", "ls", "bin", "lbin",
            "fbin", "d", "t", "ts_us", "ts_ns",
        ] {
            compare_batch_slices(
                std::slice::from_ref(&forward),
                std::slice::from_ref(&reversed),
                CompareOrder::SortByKeys(&[key, "i32"]),
            )
            .unwrap_or_else(|e| panic!("SortByKeys({key}) failed: {e}"));
        }
    }
}
