//! Property tests for the logical type system and the canonical SQL Server mapping.
#![allow(clippy::arithmetic_side_effects, missing_docs)]

use std::sync::Arc;

use arrow::datatypes::{DataType, TimeUnit};
use proptest::prelude::*;
use unbak_types::mssql::MssqlTypeMapper;
use unbak_types::{LogicalType, NativeLength, NativeType, TypeError, TypeMapper, UuidByteOrder};

fn time_unit() -> impl Strategy<Value = TimeUnit> {
    prop_oneof![
        Just(TimeUnit::Second),
        Just(TimeUnit::Millisecond),
        Just(TimeUnit::Microsecond),
        Just(TimeUnit::Nanosecond),
    ]
}

fn valid_logical() -> impl Strategy<Value = LogicalType> {
    prop_oneof![
        Just(LogicalType::Boolean),
        Just(LogicalType::Int8),
        Just(LogicalType::Int16),
        Just(LogicalType::Int32),
        Just(LogicalType::Int64),
        Just(LogicalType::UInt8),
        Just(LogicalType::UInt16),
        Just(LogicalType::UInt32),
        Just(LogicalType::UInt64),
        Just(LogicalType::Float32),
        Just(LogicalType::Float64),
        (1u8..=38)
            .prop_flat_map(|p| (Just(p), 0..=p))
            .prop_map(|(precision, scale)| LogicalType::Decimal { precision, scale }),
        Just(LogicalType::Date),
        prop_oneof![Just(TimeUnit::Microsecond), Just(TimeUnit::Nanosecond)]
            .prop_map(|unit| LogicalType::Time { unit }),
        (
            time_unit(),
            proptest::option::of(prop_oneof![Just("UTC"), Just("+01:00")])
        )
            .prop_map(|(unit, tz)| LogicalType::Timestamp {
                unit,
                timezone: tz.map(Arc::from),
            }),
        Just(LogicalType::Utf8),
        Just(LogicalType::Binary),
        (1i32..=4096).prop_map(|width| LogicalType::FixedBinary { width }),
        Just(LogicalType::Uuid(UuidByteOrder::MssqlMixedEndian)),
        Just(LogicalType::Uuid(UuidByteOrder::Rfc4122)),
    ]
}

proptest! {
    /// Every valid logical type survives logical → Arrow field → logical unchanged.
    #[test]
    fn logical_round_trips_through_arrow_field(t in valid_logical(), nullable: bool) {
        prop_assert!(t.validate().is_ok());
        let field = t.arrow_field("c", nullable);
        prop_assert_eq!(field.data_type(), &t.to_arrow());
        prop_assert_eq!(field.is_nullable(), nullable);
        prop_assert_eq!(LogicalType::from_arrow_field(&field), Ok(t));
    }

    /// decimal(p,s) and numeric(p,s) map to Decimal128(p,s) for every valid pair, and are
    /// rejected otherwise.
    #[test]
    fn mssql_decimal_maps_precision_and_scale(p in 0u8..=60, s in 0u8..=60, numeric: bool) {
        let name = if numeric { "numeric" } else { "decimal" };
        let native = NativeType::new(name).with_precision(p).with_scale(s);
        let got = MssqlTypeMapper.to_logical(&native).map(|t| t.to_arrow());
        if (1..=38).contains(&p) && s <= p {
            prop_assert_eq!(got, Ok(DataType::Decimal128(p, i8::try_from(s).unwrap_or(0))));
        } else {
            let is_invalid = matches!(got, Err(TypeError::InvalidParameter { .. }));
            prop_assert!(is_invalid);
        }
    }

    /// time(n) and datetime2(n) always map to nanoseconds, whatever n in 0..=7.
    #[test]
    fn mssql_fractional_scale_never_changes_unit(n in 0u8..=7) {
        prop_assert_eq!(
            MssqlTypeMapper.to_logical(&NativeType::new("time").with_scale(n)).map(|t| t.to_arrow()),
            Ok(DataType::Time64(TimeUnit::Nanosecond))
        );
        prop_assert_eq!(
            MssqlTypeMapper.to_logical(&NativeType::new("datetime2").with_scale(n)).map(|t| t.to_arrow()),
            Ok(DataType::Timestamp(TimeUnit::Nanosecond, None))
        );
    }

    /// Character types of any in-row length map to Utf8; binary types to Binary.
    #[test]
    fn mssql_in_row_strings_map_by_family(len in 1u32..=4000) {
        for name in ["char", "varchar", "nchar", "nvarchar"] {
            let native = NativeType::new(name).with_length(NativeLength::Fixed(len));
            prop_assert_eq!(MssqlTypeMapper.to_logical(&native), Ok(LogicalType::Utf8));
        }
        for name in ["binary", "varbinary"] {
            let native = NativeType::new(name).with_length(NativeLength::Fixed(len));
            prop_assert_eq!(MssqlTypeMapper.to_logical(&native), Ok(LogicalType::Binary));
        }
    }

    /// The mapper never panics and every type it accepts is a valid logical type.
    #[test]
    fn mssql_mapper_is_total(
        name in "[a-zA-Z0-9_ ]{0,20}",
        precision in proptest::option::of(any::<u8>()),
        scale in proptest::option::of(any::<u8>()),
        length in proptest::option::of(prop_oneof![
            any::<u32>().prop_map(NativeLength::Fixed),
            Just(NativeLength::Max)
        ]),
    ) {
        let mut native = NativeType::new(&name);
        if let Some(p) = precision { native = native.with_precision(p); }
        if let Some(s) = scale { native = native.with_scale(s); }
        if let Some(l) = length { native = native.with_length(l); }
        if let Ok(t) = MssqlTypeMapper.to_logical(&native) {
            prop_assert!(t.validate().is_ok());
        }
    }
}
