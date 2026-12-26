//! Fixed typed constant literal replacement (`constant`) for Arrow arrays.
//!
//! Parses the configured literal once per batch via [`unbak_policy::parse_constant_literal`] and
//! materializes an Arrow array matching the source column's [`LogicalType`] and `DataType`.
//! Preserves `NULL` rows when `preserve_nulls == true`, or replaces every row (including `NULL`s)
//! when `preserve_nulls == false`.

use std::sync::Arc;

use arrow_array::builder::{
    BooleanBuilder, Decimal128Builder, FixedSizeBinaryBuilder, GenericBinaryBuilder,
    GenericStringBuilder, PrimitiveBuilder,
};
use arrow_array::types::{
    Date32Type, Float32Type, Float64Type, Int8Type, Int16Type, Int32Type, Int64Type,
    Time64NanosecondType, TimestampMicrosecondType, TimestampNanosecondType, UInt8Type,
};
use arrow_array::{Array, ArrayRef, ArrowPrimitiveType, OffsetSizeTrait};
use arrow_schema::DataType;
use unbak_policy::{ParsedConstant, PolicyError, parse_constant_literal};
use unbak_types::LogicalType;

use crate::error::{DeidError, Result};

fn fill_rows<B>(
    builder: &mut B,
    array: &dyn Array,
    preserve_nulls: bool,
    mut append_null: impl FnMut(&mut B),
    mut append_value: impl FnMut(&mut B),
) {
    for i in 0..array.len() {
        if preserve_nulls && array.is_null(i) {
            append_null(builder);
        } else {
            append_value(builder);
        }
    }
}

fn fill_primitive<T: ArrowPrimitiveType>(
    array: &dyn Array,
    value: T::Native,
    preserve_nulls: bool,
) -> ArrayRef {
    fill_primitive_with_builder(
        PrimitiveBuilder::<T>::with_capacity(array.len()),
        array,
        value,
        preserve_nulls,
    )
}

fn fill_primitive_with_builder<T: ArrowPrimitiveType>(
    mut builder: PrimitiveBuilder<T>,
    array: &dyn Array,
    value: T::Native,
    preserve_nulls: bool,
) -> ArrayRef {
    fill_rows(
        &mut builder,
        array,
        preserve_nulls,
        PrimitiveBuilder::append_null,
        |b| b.append_value(value),
    );
    Arc::new(builder.finish())
}

fn fill_boolean(array: &dyn Array, value: bool, preserve_nulls: bool) -> ArrayRef {
    let mut builder = BooleanBuilder::with_capacity(array.len());
    fill_rows(
        &mut builder,
        array,
        preserve_nulls,
        BooleanBuilder::append_null,
        |b| b.append_value(value),
    );
    Arc::new(builder.finish())
}

fn fill_string<O: OffsetSizeTrait>(
    array: &dyn Array,
    value: &str,
    preserve_nulls: bool,
) -> ArrayRef {
    let n = array.len();
    let mut builder = GenericStringBuilder::<O>::with_capacity(n, n.saturating_mul(value.len()));
    fill_rows(
        &mut builder,
        array,
        preserve_nulls,
        GenericStringBuilder::append_null,
        |b| b.append_value(value),
    );
    Arc::new(builder.finish())
}

fn fill_binary<O: OffsetSizeTrait>(
    array: &dyn Array,
    value: &[u8],
    preserve_nulls: bool,
) -> ArrayRef {
    let n = array.len();
    let mut builder = GenericBinaryBuilder::<O>::with_capacity(n, n.saturating_mul(value.len()));
    fill_rows(
        &mut builder,
        array,
        preserve_nulls,
        GenericBinaryBuilder::append_null,
        |b| b.append_value(value),
    );
    Arc::new(builder.finish())
}

fn fill_fixed_size_binary(
    array: &dyn Array,
    byte_width: i32,
    value: &[u8],
    preserve_nulls: bool,
    op: &'static str,
) -> Result<ArrayRef> {
    let mut builder = FixedSizeBinaryBuilder::with_capacity(array.len(), byte_width);
    for i in 0..array.len() {
        if preserve_nulls && array.is_null(i) {
            builder.append_null();
        } else {
            builder
                .append_value(value)
                .map_err(|err| DeidError::arrow(op, &err))?;
        }
    }
    Ok(Arc::new(builder.finish()))
}

fn materialize_constant(
    column: &str,
    array: &dyn Array,
    logical_type: &LogicalType,
    parsed: &ParsedConstant,
    preserve_nulls: bool,
) -> Result<ArrayRef> {
    match (logical_type, parsed) {
        (LogicalType::Boolean, ParsedConstant::Boolean(v)) => {
            Ok(fill_boolean(array, *v, preserve_nulls))
        }
        (LogicalType::Int8, ParsedConstant::Int8(v)) => {
            Ok(fill_primitive::<Int8Type>(array, *v, preserve_nulls))
        }
        (LogicalType::Int16, ParsedConstant::Int16(v)) => {
            Ok(fill_primitive::<Int16Type>(array, *v, preserve_nulls))
        }
        (LogicalType::Int32, ParsedConstant::Int32(v)) => {
            Ok(fill_primitive::<Int32Type>(array, *v, preserve_nulls))
        }
        (LogicalType::Int64, ParsedConstant::Int64(v)) => {
            Ok(fill_primitive::<Int64Type>(array, *v, preserve_nulls))
        }
        (LogicalType::UInt8, ParsedConstant::UInt8(v)) => {
            Ok(fill_primitive::<UInt8Type>(array, *v, preserve_nulls))
        }
        (LogicalType::Float32, ParsedConstant::Float32(v)) => {
            Ok(fill_primitive::<Float32Type>(array, *v, preserve_nulls))
        }
        (LogicalType::Float64, ParsedConstant::Float64(v)) => {
            Ok(fill_primitive::<Float64Type>(array, *v, preserve_nulls))
        }
        (
            LogicalType::Decimal { .. },
            ParsedConstant::Decimal128 {
                value: v,
                precision,
                scale,
            },
        ) => Ok(fill_primitive_with_builder(
            Decimal128Builder::with_capacity(array.len())
                .with_data_type(DataType::Decimal128(*precision, *scale)),
            array,
            *v,
            preserve_nulls,
        )),
        (LogicalType::Utf8, ParsedConstant::Utf8(v)) => {
            Ok(fill_string::<i32>(array, v, preserve_nulls))
        }
        (LogicalType::LargeUtf8, ParsedConstant::Utf8(v)) => {
            Ok(fill_string::<i64>(array, v, preserve_nulls))
        }
        (LogicalType::Binary, ParsedConstant::Binary(v)) => {
            Ok(fill_binary::<i32>(array, v, preserve_nulls))
        }
        (LogicalType::LargeBinary, ParsedConstant::Binary(v)) => {
            Ok(fill_binary::<i64>(array, v, preserve_nulls))
        }
        (LogicalType::FixedSizeBinary(len), ParsedConstant::Binary(v)) => {
            fill_fixed_size_binary(array, *len, v, preserve_nulls, "constant_fixed_size_binary")
        }
        (LogicalType::Uuid, ParsedConstant::Binary(v)) => {
            fill_fixed_size_binary(array, 16, v, preserve_nulls, "constant_uuid")
        }
        (LogicalType::Date32, ParsedConstant::Date32(v)) => {
            Ok(fill_primitive::<Date32Type>(array, *v, preserve_nulls))
        }
        (LogicalType::Time64Nanosecond, ParsedConstant::Time64Nanosecond(v)) => Ok(
            fill_primitive::<Time64NanosecondType>(array, *v, preserve_nulls),
        ),
        (LogicalType::TimestampMicrosecond, ParsedConstant::TimestampMicrosecond(v)) => Ok(
            fill_primitive::<TimestampMicrosecondType>(array, *v, preserve_nulls),
        ),
        (LogicalType::TimestampNanosecond, ParsedConstant::TimestampNanosecond(v)) => Ok(
            fill_primitive::<TimestampNanosecondType>(array, *v, preserve_nulls),
        ),
        _ => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: "constant",
            data_type: format!("{:?}", array.data_type()),
        }),
    }
}

/// Replace values in `array` with the parsed constant `value` matching `logical_type`.
///
/// - When `preserve_nulls == true`, `NULL` entries in `array` remain `NULL`.
/// - When `preserve_nulls == false`, every row (including `NULL`s) receives the constant value.
///
/// # Errors
/// - [`DeidError::Policy`] if `value` does not parse cleanly into `logical_type`.
/// - [`DeidError::Arrow`] if Arrow builder construction fails (e.g. fixed-size binary mismatch).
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

    materialize_constant(column, array, logical_type, &parsed, preserve_nulls)
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_array::{
        BinaryArray, BooleanArray, Date32Array, Decimal128Array, FixedSizeBinaryArray, Int32Array,
        LargeBinaryArray, LargeStringArray, StringArray, Time64NanosecondArray,
        TimestampMicrosecondArray, TimestampNanosecondArray,
    };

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

    #[test]
    fn constant_array_handles_large_utf8_and_binary_types() {
        let large_str_in: ArrayRef = Arc::new(LargeStringArray::from(vec![Some("OLD"), None]));
        let large_str_keep = constant_array(
            "notes",
            large_str_in.as_ref(),
            &LogicalType::LargeUtf8,
            "REDACTED",
            true,
        )
        .expect("large utf8 keep nulls");
        let ls = large_str_keep
            .as_any()
            .downcast_ref::<LargeStringArray>()
            .unwrap();
        assert_eq!(ls.data_type(), &DataType::LargeUtf8);
        assert_eq!(ls.value(0), "REDACTED");
        assert!(ls.is_null(1));

        let bin_in: ArrayRef = Arc::new(BinaryArray::from(vec![Some(b"abc".as_slice()), None]));
        let bin_keep = constant_array(
            "payload",
            bin_in.as_ref(),
            &LogicalType::Binary,
            "0xdeadbeef",
            true,
        )
        .expect("binary keep nulls");
        let b = bin_keep.as_any().downcast_ref::<BinaryArray>().unwrap();
        assert_eq!(b.data_type(), &DataType::Binary);
        assert_eq!(b.value(0), &[0xde, 0xad, 0xbe, 0xef]);
        assert!(b.is_null(1));

        let large_bin_in: ArrayRef =
            Arc::new(LargeBinaryArray::from(vec![Some(b"xyz".as_slice()), None]));
        let large_bin_fill = constant_array(
            "blob",
            large_bin_in.as_ref(),
            &LogicalType::LargeBinary,
            "0x0102",
            false,
        )
        .expect("large binary overwrite nulls");
        let lb = large_bin_fill
            .as_any()
            .downcast_ref::<LargeBinaryArray>()
            .unwrap();
        assert_eq!(lb.data_type(), &DataType::LargeBinary);
        assert_eq!(lb.value(0), &[0x01, 0x02]);
        assert_eq!(lb.value(1), &[0x01, 0x02]);
    }

    #[test]
    fn constant_array_handles_fixed_size_binary_and_uuid() {
        let fixed_in: ArrayRef = Arc::new(
            FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                vec![Some([1_u8, 2, 3, 4]), None].into_iter(),
                4,
            )
            .unwrap(),
        );
        let fixed_out = constant_array(
            "tag",
            fixed_in.as_ref(),
            &LogicalType::FixedSizeBinary(4),
            "0x0a0b0c0d",
            true,
        )
        .expect("fixed size binary keep nulls");
        let fsb = fixed_out
            .as_any()
            .downcast_ref::<FixedSizeBinaryArray>()
            .unwrap();
        assert_eq!(fsb.data_type(), &DataType::FixedSizeBinary(4));
        assert_eq!(fsb.value(0), &[0x0a, 0x0b, 0x0c, 0x0d]);
        assert!(fsb.is_null(1));

        let uuid_in: ArrayRef = Arc::new(
            FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                vec![Some([0_u8; 16]), None].into_iter(),
                16,
            )
            .unwrap(),
        );
        let uuid_out = constant_array(
            "external_id",
            uuid_in.as_ref(),
            &LogicalType::Uuid,
            "00112233-4455-6677-8899-aabbccddeeff",
            false,
        )
        .expect("uuid overwrite nulls");
        let u = uuid_out
            .as_any()
            .downcast_ref::<FixedSizeBinaryArray>()
            .unwrap();
        let expected_uuid = [
            0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff,
        ];
        assert_eq!(u.data_type(), &DataType::FixedSizeBinary(16));
        assert_eq!(u.value(0), &expected_uuid);
        assert_eq!(u.value(1), &expected_uuid);

        let fsb_err = materialize_constant(
            "tag",
            fixed_in.as_ref(),
            &LogicalType::FixedSizeBinary(4),
            &ParsedConstant::Binary(vec![0x01, 0x02]),
            true,
        )
        .expect_err("fixed size binary width mismatch");
        assert!(matches!(
            fsb_err,
            DeidError::Arrow {
                context: "constant_fixed_size_binary",
                ..
            }
        ));

        let uuid_err = materialize_constant(
            "external_id",
            uuid_in.as_ref(),
            &LogicalType::Uuid,
            &ParsedConstant::Binary(vec![0x01, 0x02]),
            true,
        )
        .expect_err("uuid width mismatch");
        assert!(matches!(
            uuid_err,
            DeidError::Arrow {
                context: "constant_uuid",
                ..
            }
        ));
    }

    #[test]
    fn constant_array_handles_temporal_types() {
        let date_in: ArrayRef = Arc::new(Date32Array::from(vec![Some(100), None]));
        let date_out = constant_array(
            "created_date",
            date_in.as_ref(),
            &LogicalType::Date32,
            "1970-01-02",
            true,
        )
        .expect("date32 constant");
        let d = date_out.as_any().downcast_ref::<Date32Array>().unwrap();
        assert_eq!(d.value(0), 1);
        assert!(d.is_null(1));

        let time_in: ArrayRef = Arc::new(Time64NanosecondArray::from(vec![Some(10), None]));
        let time_out = constant_array(
            "event_time",
            time_in.as_ref(),
            &LogicalType::Time64Nanosecond,
            "00:00:01.5",
            false,
        )
        .expect("time64 constant");
        let t = time_out
            .as_any()
            .downcast_ref::<Time64NanosecondArray>()
            .unwrap();
        assert_eq!(t.value(0), 1_500_000_000);
        assert_eq!(t.value(1), 1_500_000_000);

        let micros_in: ArrayRef = Arc::new(TimestampMicrosecondArray::from(vec![Some(10), None]));
        let micros_out = constant_array(
            "updated_at",
            micros_in.as_ref(),
            &LogicalType::TimestampMicrosecond,
            "1970-01-01T00:00:02Z",
            true,
        )
        .expect("timestamp us constant");
        let tus = micros_out
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        assert_eq!(tus.value(0), 2_000_000);
        assert!(tus.is_null(1));

        let nanos_in: ArrayRef = Arc::new(TimestampNanosecondArray::from(vec![Some(10), None]));
        let nanos_out = constant_array(
            "logged_at",
            nanos_in.as_ref(),
            &LogicalType::TimestampNanosecond,
            "1970-01-01T00:00:03.000000004Z",
            false,
        )
        .expect("timestamp ns constant");
        let tns = nanos_out
            .as_any()
            .downcast_ref::<TimestampNanosecondArray>()
            .unwrap();
        assert_eq!(tns.value(0), 3_000_000_004);
        assert_eq!(tns.value(1), 3_000_000_004);
    }

    #[test]
    fn constant_array_preserves_decimal128_precision_and_scale() {
        let dec_ty = LogicalType::decimal(18, 4).unwrap();
        let dec_in: ArrayRef = Arc::new(
            Decimal128Array::from(vec![Some(10_000), None])
                .with_data_type(DataType::Decimal128(18, 4)),
        );
        let dec_out = constant_array("amount", dec_in.as_ref(), &dec_ty, "-123.45", true)
            .expect("decimal128 constant");
        assert_eq!(dec_out.data_type(), &DataType::Decimal128(18, 4));
        let dec_arr = dec_out.as_any().downcast_ref::<Decimal128Array>().unwrap();
        assert_eq!(dec_arr.value(0), -1_234_500);
        assert!(dec_arr.is_null(1));
    }

    #[test]
    fn constant_array_unsupported_type_fallback_returns_error() {
        let i32_in: ArrayRef = Arc::new(Int32Array::from(vec![Some(1)]));
        let err = materialize_constant(
            "mismatched_col",
            i32_in.as_ref(),
            &LogicalType::Int32,
            &ParsedConstant::Boolean(true),
            true,
        )
        .expect_err("mismatched logical type and parsed constant");
        assert!(matches!(
            err,
            DeidError::UnsupportedType {
                ref column,
                operation: "constant",
                ref data_type,
            } if column == "mismatched_col" && data_type == "Int32"
        ));
    }
}
