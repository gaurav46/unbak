//! Fixed typed constant literal replacement (`constant`) for Arrow arrays.
//!
//! Precompiles constant literals via [`unbak_policy::parse_constant_literal`] and materializes
//! Arrow arrays in bulk matching the source column's [`LogicalType`] and `DataType`.
//! Preserves `NULL` rows by reusing the input null bitmap when `preserve_nulls == true`, or
//! replaces every row (including `NULL`s) when `preserve_nulls == false`.

use std::sync::Arc;

use arrow_array::builder::BooleanBufferBuilder;
use arrow_array::types::{
    Date32Type, Decimal128Type, Float32Type, Float64Type, Int8Type, Int16Type, Int32Type,
    Int64Type, Time64NanosecondType, TimestampMicrosecondType, TimestampNanosecondType, UInt8Type,
};
use arrow_array::{
    Array, ArrayRef, ArrowPrimitiveType, BooleanArray, FixedSizeBinaryArray, GenericBinaryArray,
    GenericStringArray, OffsetSizeTrait, PrimitiveArray,
};
use arrow_schema::{ArrowError, DataType};
use unbak_policy::{ParsedConstant, PolicyError, parse_constant_literal};
use unbak_types::LogicalType;

use crate::error::{DeidError, Result};

fn fill_primitive<T: ArrowPrimitiveType>(
    array: &dyn Array,
    value: T::Native,
    preserve_nulls: bool,
) -> ArrayRef {
    let n = array.len();
    let nulls = if preserve_nulls && array.null_count() > 0 {
        array.nulls().cloned()
    } else {
        None
    };
    Arc::new(PrimitiveArray::<T>::new(vec![value; n].into(), nulls))
}

fn fill_decimal128(
    array: &dyn Array,
    value: i128,
    precision: u8,
    scale: i8,
    preserve_nulls: bool,
) -> ArrayRef {
    let n = array.len();
    let nulls = if preserve_nulls && array.null_count() > 0 {
        array.nulls().cloned()
    } else {
        None
    };
    Arc::new(
        PrimitiveArray::<Decimal128Type>::new(vec![value; n].into(), nulls)
            .with_data_type(DataType::Decimal128(precision, scale)),
    )
}

fn fill_boolean(array: &dyn Array, value: bool, preserve_nulls: bool) -> ArrayRef {
    let n = array.len();
    let nulls = if preserve_nulls && array.null_count() > 0 {
        array.nulls().cloned()
    } else {
        None
    };
    let mut builder = BooleanBufferBuilder::new(n);
    builder.append_n(n, value);
    Arc::new(BooleanArray::new(builder.finish(), nulls))
}

fn fill_string<O: OffsetSizeTrait>(
    array: &dyn Array,
    value: &str,
    preserve_nulls: bool,
    op: &'static str,
) -> Result<ArrayRef> {
    let n = array.len();
    let nulls = if preserve_nulls && array.null_count() > 0 {
        if array.null_count() == n {
            return Ok(Arc::new(GenericStringArray::<O>::new_null(n)));
        }
        array.nulls().cloned()
    } else {
        None
    };
    let repeated = GenericStringArray::<O>::try_new_repeated(value, n)
        .map_err(|err| DeidError::arrow(op, &err))?;
    if nulls.is_some() {
        let (offsets, values, _) = repeated.into_parts();
        let arr = GenericStringArray::<O>::try_new(offsets, values, nulls)
            .map_err(|err| DeidError::arrow(op, &err))?;
        Ok(Arc::new(arr))
    } else {
        Ok(Arc::new(repeated))
    }
}

fn fill_binary<O: OffsetSizeTrait>(
    array: &dyn Array,
    value: &[u8],
    preserve_nulls: bool,
    op: &'static str,
) -> Result<ArrayRef> {
    let n = array.len();
    let nulls = if preserve_nulls && array.null_count() > 0 {
        if array.null_count() == n {
            return Ok(Arc::new(GenericBinaryArray::<O>::new_null(n)));
        }
        array.nulls().cloned()
    } else {
        None
    };
    let repeated = GenericBinaryArray::<O>::try_new_repeated(value, n)
        .map_err(|err| DeidError::arrow(op, &err))?;
    if nulls.is_some() {
        let (offsets, values, _) = repeated.into_parts();
        let arr = GenericBinaryArray::<O>::try_new(offsets, values, nulls)
            .map_err(|err| DeidError::arrow(op, &err))?;
        Ok(Arc::new(arr))
    } else {
        Ok(Arc::new(repeated))
    }
}

fn fill_fixed_size_binary(
    array: &dyn Array,
    byte_width: i32,
    value: &[u8],
    preserve_nulls: bool,
    op: &'static str,
) -> Result<ArrayRef> {
    let expected_width = usize::try_from(byte_width).map_err(|_| {
        DeidError::arrow(
            op,
            &ArrowError::InvalidArgumentError(format!(
                "Value length cannot be negative, got {byte_width}"
            )),
        )
    })?;
    if value.len() != expected_width {
        return Err(DeidError::arrow(
            op,
            &ArrowError::InvalidArgumentError(format!(
                "FixedSizeBinaryArray requires {expected_width} bytes per value, got {}",
                value.len()
            )),
        ));
    }

    let n = array.len();
    let total_bytes = n.checked_mul(expected_width).ok_or_else(|| {
        DeidError::arrow(
            op,
            &ArrowError::MemoryError(format!(
                "FixedSizeBinaryArray buffer size overflow ({n} * {expected_width})"
            )),
        )
    })?;
    let mut bytes = Vec::new();
    if total_bytes > 0 {
        bytes
            .try_reserve_exact(total_bytes)
            .map_err(|err| DeidError::arrow(op, &ArrowError::MemoryError(err.to_string())))?;
        bytes.extend_from_slice(value);
        while bytes.len() < total_bytes {
            let to_copy = bytes.len().min(total_bytes - bytes.len());
            bytes.extend_from_within(..to_copy);
        }
    }
    let nulls = if preserve_nulls && array.null_count() > 0 {
        array.nulls().cloned()
    } else {
        None
    };
    let arr = FixedSizeBinaryArray::try_new_with_len(byte_width, bytes.into(), nulls, n)
        .map_err(|err| DeidError::arrow(op, &err))?;
    Ok(Arc::new(arr))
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
        ) => Ok(fill_decimal128(
            array,
            *v,
            *precision,
            *scale,
            preserve_nulls,
        )),
        (LogicalType::Utf8, ParsedConstant::Utf8(v)) => {
            fill_string::<i32>(array, v, preserve_nulls, "constant_utf8")
        }
        (LogicalType::LargeUtf8, ParsedConstant::Utf8(v)) => {
            fill_string::<i64>(array, v, preserve_nulls, "constant_large_utf8")
        }
        (LogicalType::Binary, ParsedConstant::Binary(v)) => {
            fill_binary::<i32>(array, v, preserve_nulls, "constant_binary")
        }
        (LogicalType::LargeBinary, ParsedConstant::Binary(v)) => {
            fill_binary::<i64>(array, v, preserve_nulls, "constant_large_binary")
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

pub(crate) fn parse_constant_for_column(
    table: &str,
    column: &str,
    logical_type: &LogicalType,
    value: &str,
) -> Result<ParsedConstant> {
    parse_constant_literal(logical_type, value).map_err(|reason| {
        DeidError::Policy(PolicyError::InvalidRule {
            table: table.to_owned(),
            column: column.to_owned(),
            reason: format!("`constant` literal invalid for `{logical_type}`: {reason}"),
        })
    })
}

pub(crate) fn constant_array_parsed(
    column: &str,
    array: &dyn Array,
    logical_type: &LogicalType,
    parsed: &ParsedConstant,
    preserve_nulls: bool,
) -> Result<ArrayRef> {
    materialize_constant(column, array, logical_type, parsed, preserve_nulls)
}

/// Replace values in `array` with the parsed constant `value` matching `logical_type`.
///
/// - When `preserve_nulls == true`, `NULL` entries in `array` remain `NULL`.
/// - When `preserve_nulls == false`, every row (including `NULL`s) receives the constant value.
///
/// # Errors
/// - [`DeidError::Policy`] if `value` does not parse cleanly into `logical_type`.
/// - [`DeidError::Arrow`] if Arrow array construction fails (e.g. fixed-size binary width mismatch
///   or string/binary offset overflow).
pub fn constant_array(
    column: &str,
    array: &dyn Array,
    logical_type: &LogicalType,
    value: &str,
    preserve_nulls: bool,
) -> Result<ArrayRef> {
    let parsed = parse_constant_for_column("<runtime>", column, logical_type, value)?;
    constant_array_parsed(column, array, logical_type, &parsed, preserve_nulls)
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

    #[test]
    fn constant_array_handles_all_remaining_primitive_types() {
        use arrow_array::{
            Float32Array, Float64Array, Int8Array, Int16Array, Int64Array, UInt8Array,
        };

        let i8_in: ArrayRef = Arc::new(Int8Array::from(vec![Some(1), None]));
        let i8_out = constant_array("c_i8", i8_in.as_ref(), &LogicalType::Int8, "-7", true)
            .expect("int8 constant");
        let i8_arr = i8_out.as_any().downcast_ref::<Int8Array>().unwrap();
        assert_eq!(i8_arr.value(0), -7);
        assert!(i8_arr.is_null(1));

        let i16_in: ArrayRef = Arc::new(Int16Array::from(vec![Some(1), None]));
        let i16_out = constant_array("c_i16", i16_in.as_ref(), &LogicalType::Int16, "320", false)
            .expect("int16 constant");
        let i16_arr = i16_out.as_any().downcast_ref::<Int16Array>().unwrap();
        assert_eq!(i16_arr.value(0), 320);
        assert_eq!(i16_arr.value(1), 320);
        assert!(i16_arr.nulls().is_none());

        let i64_in: ArrayRef = Arc::new(Int64Array::from(vec![Some(1), None]));
        let i64_out = constant_array(
            "c_i64",
            i64_in.as_ref(),
            &LogicalType::Int64,
            "-9000000000",
            true,
        )
        .expect("int64 constant");
        let i64_arr = i64_out.as_any().downcast_ref::<Int64Array>().unwrap();
        assert_eq!(i64_arr.value(0), -9_000_000_000);
        assert!(i64_arr.is_null(1));

        let u8_in: ArrayRef = Arc::new(UInt8Array::from(vec![Some(1), None]));
        let u8_out = constant_array("c_u8", u8_in.as_ref(), &LogicalType::UInt8, "255", false)
            .expect("uint8 constant");
        let u8_arr = u8_out.as_any().downcast_ref::<UInt8Array>().unwrap();
        assert_eq!(u8_arr.value(0), 255);
        assert_eq!(u8_arr.value(1), 255);

        let f32_in: ArrayRef = Arc::new(Float32Array::from(vec![Some(1.0), None]));
        let f32_out = constant_array("c_f32", f32_in.as_ref(), &LogicalType::Float32, "1.5", true)
            .expect("float32 constant");
        let f32_arr = f32_out.as_any().downcast_ref::<Float32Array>().unwrap();
        assert!((f32_arr.value(0) - 1.5_f32).abs() < f32::EPSILON);
        assert!(f32_arr.is_null(1));

        let f64_in: ArrayRef = Arc::new(Float64Array::from(vec![Some(1.0), None]));
        let f64_out = constant_array(
            "c_f64",
            f64_in.as_ref(),
            &LogicalType::Float64,
            "-2.25",
            false,
        )
        .expect("float64 constant");
        let f64_arr = f64_out.as_any().downcast_ref::<Float64Array>().unwrap();
        assert!((f64_arr.value(0) + 2.25_f64).abs() < f64::EPSILON);
        assert!((f64_arr.value(1) + 2.25_f64).abs() < f64::EPSILON);
    }

    #[test]
    fn constant_array_handles_empty_arrays_across_kinds() {
        let dec_ty = LogicalType::decimal(10, 2).unwrap();
        let cases: Vec<(ArrayRef, LogicalType, &str)> = vec![
            (
                Arc::new(BooleanArray::from(Vec::<Option<bool>>::new())),
                LogicalType::Boolean,
                "true",
            ),
            (
                Arc::new(Int32Array::from(Vec::<Option<i32>>::new())),
                LogicalType::Int32,
                "42",
            ),
            (
                Arc::new(
                    Decimal128Array::from(Vec::<Option<i128>>::new())
                        .with_data_type(DataType::Decimal128(10, 2)),
                ),
                dec_ty,
                "12.34",
            ),
            (
                Arc::new(StringArray::from(Vec::<Option<&str>>::new())),
                LogicalType::Utf8,
                "EMPTY",
            ),
            (
                Arc::new(LargeStringArray::from(Vec::<Option<&str>>::new())),
                LogicalType::LargeUtf8,
                "EMPTY",
            ),
            (
                Arc::new(BinaryArray::from(Vec::<Option<&[u8]>>::new())),
                LogicalType::Binary,
                "0xabcd",
            ),
            (
                Arc::new(LargeBinaryArray::from(Vec::<Option<&[u8]>>::new())),
                LogicalType::LargeBinary,
                "0xabcd",
            ),
            (
                Arc::new(
                    FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                        std::iter::empty::<Option<[u8; 4]>>(),
                        4,
                    )
                    .unwrap(),
                ),
                LogicalType::FixedSizeBinary(4),
                "0x01020304",
            ),
            (
                Arc::new(
                    FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                        std::iter::empty::<Option<[u8; 16]>>(),
                        16,
                    )
                    .unwrap(),
                ),
                LogicalType::Uuid,
                "00112233-4455-6677-8899-aabbccddeeff",
            ),
        ];

        for (input, logical_type, literal) in cases {
            for preserve_nulls in [true, false] {
                let out = constant_array(
                    "col",
                    input.as_ref(),
                    &logical_type,
                    literal,
                    preserve_nulls,
                )
                .expect("empty constant array");
                assert!(out.is_empty());
                assert_eq!(out.null_count(), 0);
                assert_eq!(out.data_type(), input.data_type());
            }
        }
    }

    #[test]
    fn constant_array_preserves_sliced_non_zero_offset_nulls() {
        let base_i32 = Int32Array::from(vec![Some(1), None, Some(3), None, Some(5)]);
        let sliced_i32 = base_i32.slice(2, 3); // [Some(3), None, Some(5)]
        assert_eq!(sliced_i32.nulls().unwrap().offset(), 2);
        let out_i32 =
            constant_array("n", &sliced_i32, &LogicalType::Int32, "99", true).expect("sliced i32");
        let a_i32 = out_i32.as_any().downcast_ref::<Int32Array>().unwrap();
        assert_eq!(a_i32.len(), 3);
        assert_eq!(a_i32.value(0), 99);
        assert!(a_i32.is_null(1));
        assert_eq!(a_i32.value(2), 99);

        let base_bool = BooleanArray::from(vec![None, Some(false), None, Some(true), None]);
        let sliced_bool = base_bool.slice(1, 3); // [Some(false), None, Some(true)]
        assert_eq!(sliced_bool.offset(), 1);
        assert_eq!(sliced_bool.nulls().unwrap().offset(), 1);
        let out_bool = constant_array("b", &sliced_bool, &LogicalType::Boolean, "true", true)
            .expect("sliced bool");
        let a_bool = out_bool.as_any().downcast_ref::<BooleanArray>().unwrap();
        assert!(a_bool.value(0));
        assert!(a_bool.is_null(1));
        assert!(a_bool.value(2));

        let base_str = StringArray::from(vec![None, Some("a"), None, Some("b")]);
        let sliced_str = base_str.slice(1, 3); // [Some("a"), None, Some("b")]
        let out_str = constant_array("s", &sliced_str, &LogicalType::Utf8, "CONST", true)
            .expect("sliced str");
        let a_str = out_str.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(a_str.value(0), "CONST");
        assert!(a_str.is_null(1));
        assert_eq!(a_str.value(2), "CONST");

        let base_fsb = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
            vec![None, Some([1_u8, 2, 3, 4]), None, Some([5, 6, 7, 8])].into_iter(),
            4,
        )
        .unwrap();
        let sliced_fsb = base_fsb.slice(1, 3);
        let out_fsb = constant_array(
            "f",
            &sliced_fsb,
            &LogicalType::FixedSizeBinary(4),
            "0xdeadbeef",
            true,
        )
        .expect("sliced fsb");
        let a_fsb = out_fsb
            .as_any()
            .downcast_ref::<FixedSizeBinaryArray>()
            .unwrap();
        assert_eq!(a_fsb.value(0), &[0xde, 0xad, 0xbe, 0xef]);
        assert!(a_fsb.is_null(1));
        assert_eq!(a_fsb.value(2), &[0xde, 0xad, 0xbe, 0xef]);
    }

    #[test]
    fn constant_array_handles_all_null_and_zero_null_inputs() {
        let all_null_str: ArrayRef = Arc::new(StringArray::from(vec![None::<&str>, None, None]));
        let keep_str = constant_array("s", all_null_str.as_ref(), &LogicalType::Utf8, "X", true)
            .expect("all-null str keep");
        assert_eq!(keep_str.len(), 3);
        assert_eq!(keep_str.null_count(), 3);

        let fill_str = constant_array("s", all_null_str.as_ref(), &LogicalType::Utf8, "X", false)
            .expect("all-null str overwrite");
        assert_eq!(fill_str.null_count(), 0);
        assert!(fill_str.nulls().is_none());
        let s_arr = fill_str.as_any().downcast_ref::<StringArray>().unwrap();
        assert_eq!(s_arr.value(0), "X");
        assert_eq!(s_arr.value(2), "X");

        let all_null_bin: ArrayRef = Arc::new(BinaryArray::from(vec![None::<&[u8]>, None]));
        let keep_bin = constant_array(
            "b",
            all_null_bin.as_ref(),
            &LogicalType::Binary,
            "0xaa",
            true,
        )
        .expect("all-null bin keep");
        assert_eq!(keep_bin.null_count(), 2);

        let zero_null_i32: ArrayRef = Arc::new(Int32Array::from(vec![10, 20, 30]));
        let out_i32 = constant_array("n", zero_null_i32.as_ref(), &LogicalType::Int32, "7", true)
            .expect("zero-null i32");
        assert!(out_i32.nulls().is_none());
        let i_arr = out_i32.as_any().downcast_ref::<Int32Array>().unwrap();
        assert_eq!(i_arr.values(), &[7, 7, 7]);
    }

    #[test]
    fn constant_array_checks_utf8_and_binary_offset_overflow_and_empty_fsb_width() {
        let big_str = "a".repeat(1_048_576);
        let rows: ArrayRef = Arc::new(StringArray::from(vec!["x"; 2_049]));
        let str_err = constant_array("s", rows.as_ref(), &LogicalType::Utf8, &big_str, false)
            .expect_err("utf8 i32 offset overflow");
        assert!(matches!(
            str_err,
            DeidError::Arrow {
                context: "constant_utf8",
                ..
            }
        ));

        let bin_rows: ArrayRef = Arc::new(BinaryArray::from(vec![b"x".as_slice(); 2_049]));
        let bin_err = constant_array_parsed(
            "b",
            bin_rows.as_ref(),
            &LogicalType::Binary,
            &ParsedConstant::Binary(vec![0xAB; 1_048_576]),
            false,
        )
        .expect_err("binary i32 offset overflow");
        assert!(matches!(
            bin_err,
            DeidError::Arrow {
                context: "constant_binary",
                ..
            }
        ));

        // Width validation runs even on empty or all-null inputs.
        let empty_fsb: ArrayRef = Arc::new(
            FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                std::iter::empty::<Option<[u8; 4]>>(),
                4,
            )
            .unwrap(),
        );
        let fsb_err = constant_array_parsed(
            "tag",
            empty_fsb.as_ref(),
            &LogicalType::FixedSizeBinary(4),
            &ParsedConstant::Binary(vec![1, 2]),
            true,
        )
        .expect_err("empty fsb width mismatch");
        assert!(matches!(
            fsb_err,
            DeidError::Arrow {
                context: "constant_fixed_size_binary",
                ..
            }
        ));

        let all_null_uuid: ArrayRef = Arc::new(
            FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                vec![None::<[u8; 16]>, None].into_iter(),
                16,
            )
            .unwrap(),
        );
        let uuid_err = constant_array_parsed(
            "ext_id",
            all_null_uuid.as_ref(),
            &LogicalType::Uuid,
            &ParsedConstant::Binary(vec![1, 2]),
            true,
        )
        .expect_err("all-null uuid width mismatch");
        assert!(matches!(
            uuid_err,
            DeidError::Arrow {
                context: "constant_uuid",
                ..
            }
        ));
    }
}
