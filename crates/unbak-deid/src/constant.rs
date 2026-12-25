//! Fixed typed constant literal replacement (`constant`) for Arrow arrays.
//!
//! Parses the configured literal once per batch via [`unbak_policy::parse_constant_literal`] and
//! materializes an Arrow array matching the source column's [`LogicalType`] and `DataType`.
//! Preserves `NULL` rows when `preserve_nulls == true`, or replaces every row (including `NULL`s)
//! when `preserve_nulls == false`.

use std::sync::Arc;

use arrow_array::Array;
use arrow_array::ArrayRef;
use arrow_array::builder::{
    BinaryBuilder, BooleanBuilder, Date32Builder, Decimal128Builder, FixedSizeBinaryBuilder,
    Float32Builder, Float64Builder, Int8Builder, Int16Builder, Int32Builder, Int64Builder,
    LargeBinaryBuilder, LargeStringBuilder, StringBuilder, Time64NanosecondBuilder,
    TimestampMicrosecondBuilder, TimestampNanosecondBuilder, UInt8Builder,
};
use arrow_schema::DataType;
use unbak_policy::{ParsedConstant, PolicyError, parse_constant_literal};
use unbak_types::LogicalType;

use crate::error::{DeidError, Result};

/// Replace values in `array` with the parsed constant `value` matching `logical_type`.
///
/// - When `preserve_nulls == true`, `NULL` entries in `array` remain `NULL`.
/// - When `preserve_nulls == false`, every row (including `NULL`s) receives the constant value.
///
/// # Errors
/// - [`DeidError::Policy`] if `value` does not parse cleanly into `logical_type`.
/// - [`DeidError::Arrow`] if Arrow builder construction fails (e.g. fixed-size binary mismatch).
#[expect(clippy::too_many_lines)]
pub fn constant_array(
    column: &str,
    array: &dyn Array,
    logical_type: &LogicalType,
    value: &str,
    preserve_nulls: bool,
) -> Result<ArrayRef> {
    let parsed = parse_constant_literal(logical_type, value).map_err(|reason| {
        DeidError::Policy(PolicyError::InvalidRule {
            table: "<runtime>".to_owned(),
            column: column.to_owned(),
            reason: format!("`constant` literal invalid for `{logical_type}`: {reason}"),
        })
    })?;

    let n = array.len();
    match (logical_type, parsed) {
        (LogicalType::Boolean, ParsedConstant::Boolean(v)) => {
            let mut builder = BooleanBuilder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Int8, ParsedConstant::Int8(v)) => {
            let mut builder = Int8Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Int16, ParsedConstant::Int16(v)) => {
            let mut builder = Int16Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Int32, ParsedConstant::Int32(v)) => {
            let mut builder = Int32Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Int64, ParsedConstant::Int64(v)) => {
            let mut builder = Int64Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::UInt8, ParsedConstant::UInt8(v)) => {
            let mut builder = UInt8Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Float32, ParsedConstant::Float32(v)) => {
            let mut builder = Float32Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Float64, ParsedConstant::Float64(v)) => {
            let mut builder = Float64Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (
            LogicalType::Decimal { .. },
            ParsedConstant::Decimal128 {
                value: v,
                precision,
                scale,
            },
        ) => {
            let mut builder = Decimal128Builder::with_capacity(n)
                .with_data_type(DataType::Decimal128(precision, scale));
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Utf8, ParsedConstant::Utf8(v)) => {
            let mut builder = StringBuilder::with_capacity(n, n.saturating_mul(v.len()));
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(&v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::LargeUtf8, ParsedConstant::Utf8(v)) => {
            let mut builder = LargeStringBuilder::with_capacity(n, n.saturating_mul(v.len()));
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(&v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Binary, ParsedConstant::Binary(v)) => {
            let mut builder = BinaryBuilder::with_capacity(n, n.saturating_mul(v.len()));
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(&v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::LargeBinary, ParsedConstant::Binary(v)) => {
            let mut builder = LargeBinaryBuilder::with_capacity(n, n.saturating_mul(v.len()));
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(&v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::FixedSizeBinary(len), ParsedConstant::Binary(v)) => {
            let mut builder = FixedSizeBinaryBuilder::with_capacity(n, *len);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder
                        .append_value(&v)
                        .map_err(|err| DeidError::arrow("constant_fixed_size_binary", &err))?;
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Uuid, ParsedConstant::Binary(v)) => {
            let mut builder = FixedSizeBinaryBuilder::with_capacity(n, 16);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder
                        .append_value(&v)
                        .map_err(|err| DeidError::arrow("constant_uuid", &err))?;
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Date32, ParsedConstant::Date32(v)) => {
            let mut builder = Date32Builder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::Time64Nanosecond, ParsedConstant::Time64Nanosecond(v)) => {
            let mut builder = Time64NanosecondBuilder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::TimestampMicrosecond, ParsedConstant::TimestampMicrosecond(v)) => {
            let mut builder = TimestampMicrosecondBuilder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        (LogicalType::TimestampNanosecond, ParsedConstant::TimestampNanosecond(v)) => {
            let mut builder = TimestampNanosecondBuilder::with_capacity(n);
            for i in 0..n {
                if preserve_nulls && array.is_null(i) {
                    builder.append_null();
                } else {
                    builder.append_value(v);
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        _ => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "constant",
            data_type: format!("{:?}", array.data_type()),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::{BooleanArray, Decimal128Array, Int32Array, StringArray};

    #[test]
    fn constant_array_replaces_typed_values_and_respects_preserve_nulls() {
        // String column with preserve_nulls = true vs false.
        let str_in: ArrayRef =
            Arc::new(StringArray::from(vec![Some("PENDING"), None, Some("OLD")]));
        let keep_nulls = constant_array(
            "status",
            str_in.as_ref(),
            &LogicalType::Utf8,
            "ACTIVE",
            true,
        )
        .expect("utf8 constant keep nulls");
        let s1 = keep_nulls.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(s1.value(0), "ACTIVE");
        assert!(s1.is_null(1));
        assert_eq!(s1.value(2), "ACTIVE");

        let overwrite_nulls = constant_array(
            "status",
            str_in.as_ref(),
            &LogicalType::Utf8,
            "ACTIVE",
            false,
        )
        .expect("utf8 constant overwrite nulls");
        let s2 = overwrite_nulls
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        assert_eq!(s2.value(0), "ACTIVE");
        assert_eq!(s2.value(1), "ACTIVE");
        assert_eq!(s2.value(2), "ACTIVE");

        // Int32, Boolean, Decimal128(10, 2).
        let i32_in: ArrayRef = Arc::new(Int32Array::from(vec![Some(10), None]));
        let i32_out = constant_array("count", i32_in.as_ref(), &LogicalType::Int32, "0", true)
            .expect("i32 constant");
        let i32_arr = i32_out.as_any().downcast_ref::<Int32Array>().unwrap();
        assert_eq!(i32_arr.value(0), 0);
        assert!(i32_arr.is_null(1));

        let bool_in: ArrayRef = Arc::new(BooleanArray::from(vec![Some(false), None]));
        let bool_out = constant_array(
            "flag",
            bool_in.as_ref(),
            &LogicalType::Boolean,
            "true",
            false,
        )
        .expect("bool constant");
        let bool_arr = bool_out.as_any().downcast_ref::<BooleanArray>().unwrap();
        assert!(bool_arr.value(0));
        assert!(bool_arr.value(1));

        let dec_ty = LogicalType::decimal(10, 2).unwrap();
        let dec_in: ArrayRef = Arc::new(
            Decimal128Array::from(vec![Some(12345), None])
                .with_data_type(DataType::Decimal128(10, 2)),
        );
        let dec_out = constant_array("amt", dec_in.as_ref(), &dec_ty, "99.95", true)
            .expect("decimal constant");
        let dec_arr = dec_out.as_any().downcast_ref::<Decimal128Array>().unwrap();
        assert_eq!(dec_arr.value(0), 9995);
        assert!(dec_arr.is_null(1));
    }
}
