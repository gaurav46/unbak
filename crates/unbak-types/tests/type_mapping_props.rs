//! Property-based tests for logical type round-tripping, decimal bounds, and MSSQL type mapping.

use proptest::prelude::*;
use unbak_types::{
    LogicalType, MAX_DECIMAL_PRECISION, MssqlTypeMapper, NativeType, TypeError, TypeMapper,
};

fn arb_logical_type() -> impl Strategy<Value = LogicalType> {
    prop_oneof![
        Just(LogicalType::Boolean),
        Just(LogicalType::Int8),
        Just(LogicalType::Int16),
        Just(LogicalType::Int32),
        Just(LogicalType::Int64),
        Just(LogicalType::UInt8),
        Just(LogicalType::Float32),
        Just(LogicalType::Float64),
        (1u8..=MAX_DECIMAL_PRECISION)
            .prop_flat_map(|p| (Just(p), 0i8..=(p as i8)))
            .prop_map(|(precision, scale)| LogicalType::Decimal { precision, scale }),
        Just(LogicalType::Utf8),
        Just(LogicalType::LargeUtf8),
        Just(LogicalType::Binary),
        Just(LogicalType::LargeBinary),
        (1i32..=8000i32).prop_map(LogicalType::FixedSizeBinary),
        Just(LogicalType::Date32),
        Just(LogicalType::Time64Nanosecond),
        Just(LogicalType::TimestampMicrosecond),
        Just(LogicalType::TimestampNanosecond),
        Just(LogicalType::Uuid),
    ]
}

fn arb_native_type() -> impl Strategy<Value = NativeType> {
    let known_names = prop_oneof![
        Just("bit".to_owned()),
        Just("tinyint".to_owned()),
        Just("smallint".to_owned()),
        Just("int".to_owned()),
        Just("bigint".to_owned()),
        Just("real".to_owned()),
        Just("float".to_owned()),
        Just("decimal".to_owned()),
        Just("numeric".to_owned()),
        Just("money".to_owned()),
        Just("smallmoney".to_owned()),
        Just("char".to_owned()),
        Just("varchar".to_owned()),
        Just("nchar".to_owned()),
        Just("nvarchar".to_owned()),
        Just("binary".to_owned()),
        Just("varbinary".to_owned()),
        Just("uniqueidentifier".to_owned()),
        Just("date".to_owned()),
        Just("time".to_owned()),
        Just("datetime".to_owned()),
        Just("smalldatetime".to_owned()),
        Just("datetime2".to_owned()),
        Just("datetimeoffset".to_owned()),
        Just("xml".to_owned()),
        Just("hierarchyid".to_owned()),
        Just("geometry".to_owned()),
        Just("geography".to_owned()),
        Just("text".to_owned()),
        Just("ntext".to_owned()),
        Just("image".to_owned()),
        Just("varchar(max)".to_owned()),
        ".{0,32}",
    ];

    (
        known_names,
        prop::option::of(any::<i32>()),
        prop::option::of(any::<u8>()),
        prop::option::of(any::<i8>()),
        any::<bool>(),
    )
        .prop_map(
            |(name, max_length, precision, scale, nullable)| NativeType {
                name,
                max_length,
                precision,
                scale,
                nullable,
            },
        )
}

proptest! {
    #[test]
    fn logical_type_round_trips_through_arrow_field(
        logical in arb_logical_type(),
        col_name in "[a-z_][a-z0-9_]{0,20}",
        nullable in any::<bool>(),
    ) {
        let field = logical.to_arrow_field(col_name.clone(), nullable)
            .expect("valid logical type converts to Arrow field");
        prop_assert_eq!(field.name(), &col_name);
        prop_assert_eq!(field.is_nullable(), nullable);

        let recovered = LogicalType::from_arrow_field(&field)
            .expect("Arrow field converts back to logical type");
        prop_assert_eq!(recovered, logical);
    }

    #[test]
    fn decimal_bounds_reject_all_out_of_range_pairs(precision in any::<u8>(), scale in any::<i8>()) {
        let valid = (1..=MAX_DECIMAL_PRECISION).contains(&precision)
            && scale >= 0
            && u8::try_from(scale).is_ok_and(|s| s <= precision);

        let res = LogicalType::decimal(precision, scale);
        if valid {
            let ty = res.expect("in-range decimal succeeds");
            let field = ty.to_arrow_field("d", true).expect("to field");
            prop_assert_eq!(LogicalType::from_arrow_field(&field).expect("from field"), ty);
        } else {
            let is_invalid_decimal = matches!(res, Err(TypeError::InvalidDecimal { .. }));
            prop_assert!(is_invalid_decimal);
        }
    }

    #[test]
    fn mssql_mapper_never_panics_and_outputs_valid_logical_types(native in arb_native_type()) {
        let mapper = MssqlTypeMapper;
        if let Ok(logical) = mapper.to_logical(&native) {
            logical.validate().expect("mapped logical type must be valid");
            let field = logical.to_arrow_field("c", native.nullable).expect("to Arrow field");
            let roundtrip = LogicalType::from_arrow_field(&field).expect("from Arrow field");
            prop_assert_eq!(roundtrip, logical);
        }
    }
}
