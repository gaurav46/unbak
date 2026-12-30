//! Canonical logical type system and lossless Arrow schema conversions.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use arrow_schema::{DataType, Field, TimeUnit};

use crate::error::TypeError;

/// Arrow field metadata key used to preserve semantic logical types that share a physical
/// Arrow `DataType` (for example, [`LogicalType::Uuid`] over `FixedSizeBinary(16)`).
pub const LOGICAL_TYPE_METADATA_KEY: &str = "unbak.logical_type";

/// Metadata tag value stored under [`LOGICAL_TYPE_METADATA_KEY`] for [`LogicalType::Uuid`].
pub const LOGICAL_TYPE_UUID_TAG: &str = "uuid";

/// Arrow field metadata key recording the original source column name when an output column is
/// emitted under an alias (`output_name != source_name`).
pub const SOURCE_COLUMN_METADATA_KEY: &str = "unbak.source_column";

/// Maximum supported decimal precision (Arrow `Decimal128` / SQL Server `DECIMAL`).
pub const MAX_DECIMAL_PRECISION: u8 = 38;

/// Maximum permitted nesting depth for [`LogicalType::List`] (1D-only across sources and sinks).
pub const MAX_LIST_DEPTH: usize = 1;

/// Canonical logical types shared across all unbak sources, transforms, and sinks.
///
/// Every source maps its native types into `LogicalType`, and every sink maps `LogicalType`
/// into target DDL, avoiding N×M connector mappers (ADR 0002).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum LogicalType {
    /// Boolean value (`true` / `false`).
    Boolean,
    /// Signed 8-bit integer.
    Int8,
    /// Signed 16-bit integer.
    Int16,
    /// Signed 32-bit integer.
    Int32,
    /// Signed 64-bit integer.
    Int64,
    /// Unsigned 8-bit integer (e.g., SQL Server `tinyint`).
    UInt8,
    /// IEEE 754 32-bit floating-point number.
    Float32,
    /// IEEE 754 64-bit floating-point number.
    Float64,
    /// Fixed-point decimal with `1 <= precision <= 38` and `0 <= scale <= precision`.
    Decimal {
        /// Total number of decimal digits (`1..=38`).
        precision: u8,
        /// Number of fractional digits (`0..=precision`).
        scale: i8,
    },
    /// UTF-8 string with 32-bit offsets.
    Utf8,
    /// UTF-8 string with 64-bit offsets.
    LargeUtf8,
    /// Variable-length binary with 32-bit offsets.
    Binary,
    /// Variable-length binary with 64-bit offsets.
    LargeBinary,
    /// Fixed-length binary array of strictly positive byte width.
    FixedSizeBinary(i32),
    /// Calendar date stored as signed 32-bit days since Unix epoch (1970-01-01).
    Date32,
    /// Time of day without timezone at nanosecond resolution.
    Time64Nanosecond,
    /// Timestamp without timezone at microsecond resolution.
    TimestampMicrosecond,
    /// Timestamp without timezone at nanosecond resolution.
    TimestampNanosecond,
    /// RFC 4122 128-bit UUID, represented physically as Arrow `FixedSizeBinary(16)` with
    /// field metadata `unbak.logical_type = "uuid"`.
    Uuid,
    /// Homogeneous single-dimensional list of elements, represented physically as Arrow
    /// `DataType::List` with a nullable `"item"` child field preserving element metadata.
    List(Box<LogicalType>),
}

impl LogicalType {
    /// Construct and validate a [`LogicalType::Decimal`].
    ///
    /// # Errors
    /// Returns [`TypeError::InvalidDecimal`] when `precision` is outside `1..=38`, `scale` is
    /// negative, or `scale > precision`.
    ///
    /// # Examples
    /// ```
    /// use unbak_types::LogicalType;
    ///
    /// let money = LogicalType::decimal(19, 4)?;
    /// assert_eq!(money, LogicalType::Decimal { precision: 19, scale: 4 });
    /// # Ok::<(), unbak_types::TypeError>(())
    /// ```
    pub fn decimal(precision: u8, scale: i8) -> Result<Self, TypeError> {
        validate_decimal(precision, scale)?;
        Ok(Self::Decimal { precision, scale })
    }

    /// Construct and validate a [`LogicalType::FixedSizeBinary`].
    ///
    /// # Errors
    /// Returns [`TypeError::InvalidFixedSizeBinary`] when `length <= 0`.
    ///
    /// # Examples
    /// ```
    /// use unbak_types::LogicalType;
    ///
    /// let fixed = LogicalType::fixed_size_binary(16)?;
    /// assert_eq!(fixed, LogicalType::FixedSizeBinary(16));
    /// # Ok::<(), unbak_types::TypeError>(())
    /// ```
    pub fn fixed_size_binary(length: i32) -> Result<Self, TypeError> {
        if length <= 0 {
            return Err(TypeError::InvalidFixedSizeBinary { length });
        }
        Ok(Self::FixedSizeBinary(length))
    }

    /// Construct and validate a 1D [`LogicalType::List`].
    ///
    /// # Errors
    /// Returns [`TypeError::NestedListUnsupported`] if `element` is itself a [`LogicalType::List`],
    /// or propagates [`TypeError`] if `element` fails [`Self::validate`].
    ///
    /// # Examples
    /// ```
    /// use unbak_types::LogicalType;
    ///
    /// let tags = LogicalType::list(LogicalType::Utf8)?;
    /// assert_eq!(tags, LogicalType::List(Box::new(LogicalType::Utf8)));
    /// # Ok::<(), unbak_types::TypeError>(())
    /// ```
    pub fn list(element: Self) -> Result<Self, TypeError> {
        if matches!(element, Self::List(_)) {
            return Err(TypeError::NestedListUnsupported);
        }
        element.validate()?;
        Ok(Self::List(Box::new(element)))
    }

    /// Validate invariants of this logical type (decimal bounds, fixed-size binary width, and
    /// 1D list element invariants).
    ///
    /// # Errors
    /// Returns [`TypeError::InvalidDecimal`], [`TypeError::InvalidFixedSizeBinary`], or
    /// [`TypeError::NestedListUnsupported`] if invalid.
    pub fn validate(&self) -> Result<(), TypeError> {
        match self {
            Self::Decimal { precision, scale } => validate_decimal(*precision, *scale),
            Self::FixedSizeBinary(length) => {
                if *length <= 0 {
                    Err(TypeError::InvalidFixedSizeBinary { length: *length })
                } else {
                    Ok(())
                }
            }
            Self::List(element) => {
                if matches!(element.as_ref(), Self::List(_)) {
                    return Err(TypeError::NestedListUnsupported);
                }
                element.validate()
            }
            _ => Ok(()),
        }
    }

    /// Convert this logical type to its physical Arrow [`DataType`].
    ///
    /// Note that [`LogicalType::Uuid`] and [`LogicalType::FixedSizeBinary`] (length 16) both map to
    /// `DataType::FixedSizeBinary(16)`. Use [`Self::to_arrow_field`] and
    /// [`Self::from_arrow_field`] for lossless one-to-one round-tripping.
    ///
    /// # Errors
    /// Returns [`TypeError`] if the logical type fails [`Self::validate`].
    pub fn to_arrow_type(&self) -> Result<DataType, TypeError> {
        self.validate()?;
        Ok(match self {
            Self::Boolean => DataType::Boolean,
            Self::Int8 => DataType::Int8,
            Self::Int16 => DataType::Int16,
            Self::Int32 => DataType::Int32,
            Self::Int64 => DataType::Int64,
            Self::UInt8 => DataType::UInt8,
            Self::Float32 => DataType::Float32,
            Self::Float64 => DataType::Float64,
            Self::Decimal { precision, scale } => DataType::Decimal128(*precision, *scale),
            Self::Utf8 => DataType::Utf8,
            Self::LargeUtf8 => DataType::LargeUtf8,
            Self::Binary => DataType::Binary,
            Self::LargeBinary => DataType::LargeBinary,
            Self::FixedSizeBinary(length) => DataType::FixedSizeBinary(*length),
            Self::Date32 => DataType::Date32,
            Self::Time64Nanosecond => DataType::Time64(TimeUnit::Nanosecond),
            Self::TimestampMicrosecond => DataType::Timestamp(TimeUnit::Microsecond, None),
            Self::TimestampNanosecond => DataType::Timestamp(TimeUnit::Nanosecond, None),
            Self::Uuid => DataType::FixedSizeBinary(16),
            Self::List(element) => DataType::List(Arc::new(element.to_arrow_field("item", true)?)),
        })
    }

    /// Convert this logical type to an Arrow [`Field`], preserving semantic metadata under
    /// [`LOGICAL_TYPE_METADATA_KEY`] where required for lossless round-tripping.
    ///
    /// # Errors
    /// Returns [`TypeError`] if the logical type fails [`Self::validate`].
    ///
    /// # Examples
    /// ```
    /// use unbak_types::LogicalType;
    ///
    /// let field = LogicalType::Uuid.to_arrow_field("patient_uuid", false)?;
    /// let recovered = LogicalType::from_arrow_field(&field)?;
    /// assert_eq!(recovered, LogicalType::Uuid);
    /// # Ok::<(), unbak_types::TypeError>(())
    /// ```
    pub fn to_arrow_field(
        &self,
        name: impl Into<String>,
        nullable: bool,
    ) -> Result<Field, TypeError> {
        let data_type = self.to_arrow_type()?;
        let mut field = Field::new(name, data_type, nullable);
        if matches!(self, Self::Uuid) {
            let mut metadata = HashMap::with_capacity(1);
            metadata.insert(
                LOGICAL_TYPE_METADATA_KEY.to_owned(),
                LOGICAL_TYPE_UUID_TAG.to_owned(),
            );
            field = field.with_metadata(metadata);
        }
        Ok(field)
    }

    /// Recover a [`LogicalType`] from an Arrow [`Field`], honoring [`LOGICAL_TYPE_METADATA_KEY`].
    ///
    /// # Errors
    /// Returns [`TypeError::InvalidLogicalMetadata`] if `unbak.logical_type` metadata is
    /// unrecognized or incompatible with the field's `DataType`, [`TypeError::UnsupportedArrowType`]
    /// if the Arrow `DataType` has no canonical mapping, or a validation error for out-of-range
    /// parameters.
    pub fn from_arrow_field(field: &Field) -> Result<Self, TypeError> {
        let data_type = field.data_type();
        if let Some(tag) = field.metadata().get(LOGICAL_TYPE_METADATA_KEY) {
            return match tag.as_str() {
                LOGICAL_TYPE_UUID_TAG => match data_type {
                    DataType::FixedSizeBinary(16) => Ok(Self::Uuid),
                    other => Err(TypeError::InvalidLogicalMetadata {
                        metadata: tag.clone(),
                        arrow_type: format!("{other:?}"),
                    }),
                },
                _ => Err(TypeError::InvalidLogicalMetadata {
                    metadata: tag.clone(),
                    arrow_type: format!("{data_type:?}"),
                }),
            };
        }
        Self::from_arrow_type(data_type)
    }

    /// Recover a [`LogicalType`] from a bare Arrow [`DataType`] (without field metadata).
    ///
    /// Because bare `DataType::FixedSizeBinary(16)` carries no metadata, it maps to
    /// [`LogicalType::FixedSizeBinary`] (length 16). Use [`Self::from_arrow_field`] when `Uuid`
    /// disambiguation is required.
    ///
    /// # Errors
    /// Returns [`TypeError::UnsupportedArrowType`], [`TypeError::InvalidDecimal`], or
    /// [`TypeError::InvalidFixedSizeBinary`].
    pub fn from_arrow_type(data_type: &DataType) -> Result<Self, TypeError> {
        match data_type {
            DataType::Boolean => Ok(Self::Boolean),
            DataType::Int8 => Ok(Self::Int8),
            DataType::Int16 => Ok(Self::Int16),
            DataType::Int32 => Ok(Self::Int32),
            DataType::Int64 => Ok(Self::Int64),
            DataType::UInt8 => Ok(Self::UInt8),
            DataType::Float32 => Ok(Self::Float32),
            DataType::Float64 => Ok(Self::Float64),
            DataType::Decimal128(precision, scale) => Self::decimal(*precision, *scale),
            DataType::Utf8 => Ok(Self::Utf8),
            DataType::LargeUtf8 => Ok(Self::LargeUtf8),
            DataType::Binary => Ok(Self::Binary),
            DataType::LargeBinary => Ok(Self::LargeBinary),
            DataType::FixedSizeBinary(length) => Self::fixed_size_binary(*length),
            DataType::Date32 => Ok(Self::Date32),
            DataType::Time64(TimeUnit::Nanosecond) => Ok(Self::Time64Nanosecond),
            DataType::Timestamp(TimeUnit::Microsecond, None) => Ok(Self::TimestampMicrosecond),
            DataType::Timestamp(TimeUnit::Nanosecond, None) => Ok(Self::TimestampNanosecond),
            DataType::List(item_field) => {
                if matches!(item_field.data_type(), DataType::List(_)) {
                    return Err(TypeError::NestedListUnsupported);
                }
                Self::list(Self::from_arrow_field(item_field.as_ref())?)
            }
            _ => Err(TypeError::UnsupportedArrowType {
                arrow_type: format!("{data_type:?}"),
            }),
        }
    }
}

impl fmt::Display for LogicalType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Boolean => f.write_str("boolean"),
            Self::Int8 => f.write_str("int8"),
            Self::Int16 => f.write_str("int16"),
            Self::Int32 => f.write_str("int32"),
            Self::Int64 => f.write_str("int64"),
            Self::UInt8 => f.write_str("uint8"),
            Self::Float32 => f.write_str("float32"),
            Self::Float64 => f.write_str("float64"),
            Self::Decimal { precision, scale } => write!(f, "decimal({precision},{scale})"),
            Self::Utf8 => f.write_str("utf8"),
            Self::LargeUtf8 => f.write_str("large_utf8"),
            Self::Binary => f.write_str("binary"),
            Self::LargeBinary => f.write_str("large_binary"),
            Self::FixedSizeBinary(len) => write!(f, "fixed_size_binary({len})"),
            Self::Date32 => f.write_str("date32"),
            Self::Time64Nanosecond => f.write_str("time64_ns"),
            Self::TimestampMicrosecond => f.write_str("timestamp_us"),
            Self::TimestampNanosecond => f.write_str("timestamp_ns"),
            Self::Uuid => f.write_str("uuid"),
            Self::List(_) => {
                let mut depth = 0usize;
                let mut cur = self;
                while let Self::List(inner) = cur {
                    if depth >= MAX_LIST_DEPTH {
                        f.write_str("list<...>")?;
                        for _ in 0..depth {
                            f.write_str(">")?;
                        }
                        return Ok(());
                    }
                    f.write_str("list<")?;
                    depth += 1;
                    cur = inner.as_ref();
                }
                write!(f, "{cur}")?;
                for _ in 0..depth {
                    f.write_str(">")?;
                }
                Ok(())
            }
        }
    }
}

fn validate_decimal(precision: u8, scale: i8) -> Result<(), TypeError> {
    if precision == 0 || precision > MAX_DECIMAL_PRECISION {
        return Err(TypeError::InvalidDecimal {
            precision,
            scale,
            reason: "precision must be in 1..=38",
        });
    }
    if scale < 0 {
        return Err(TypeError::InvalidDecimal {
            precision,
            scale,
            reason: "scale must be non-negative",
        });
    }
    let scale_u8 = u8::try_from(scale).map_err(|_| TypeError::InvalidDecimal {
        precision,
        scale,
        reason: "scale must be non-negative",
    })?;
    if scale_u8 > precision {
        return Err(TypeError::InvalidDecimal {
            precision,
            scale,
            reason: "scale must not exceed precision",
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uuid_and_fixed_size_binary_16_disambiguate_cleanly() {
        let uuid_field = LogicalType::Uuid
            .to_arrow_field("id", false)
            .expect("uuid field");
        let bin16_field = LogicalType::FixedSizeBinary(16)
            .to_arrow_field("hash", false)
            .expect("binary16 field");

        assert_eq!(uuid_field.data_type(), &DataType::FixedSizeBinary(16));
        assert_eq!(bin16_field.data_type(), &DataType::FixedSizeBinary(16));
        assert_eq!(
            uuid_field.metadata().get(LOGICAL_TYPE_METADATA_KEY),
            Some(&LOGICAL_TYPE_UUID_TAG.to_owned())
        );
        assert!(
            bin16_field
                .metadata()
                .get(LOGICAL_TYPE_METADATA_KEY)
                .is_none()
        );

        assert_eq!(
            LogicalType::from_arrow_field(&uuid_field).expect("decode uuid"),
            LogicalType::Uuid
        );
        assert_eq!(
            LogicalType::from_arrow_field(&bin16_field).expect("decode bin16"),
            LogicalType::FixedSizeBinary(16)
        );
    }

    #[test]
    fn mismatched_uuid_metadata_is_rejected() {
        let mut meta = HashMap::new();
        meta.insert(
            LOGICAL_TYPE_METADATA_KEY.to_owned(),
            LOGICAL_TYPE_UUID_TAG.to_owned(),
        );
        let bad_field = Field::new("bad", DataType::Utf8, false).with_metadata(meta);
        assert!(matches!(
            LogicalType::from_arrow_field(&bad_field),
            Err(TypeError::InvalidLogicalMetadata { .. })
        ));
    }

    #[test]
    fn decimal_bounds_are_enforced() {
        assert!(LogicalType::decimal(0, 0).is_err());
        assert!(LogicalType::decimal(39, 0).is_err());
        assert!(LogicalType::decimal(10, -1).is_err());
        assert!(LogicalType::decimal(10, 11).is_err());
        assert!(LogicalType::decimal(1, 0).is_ok());
        assert!(LogicalType::decimal(38, 38).is_ok());
    }

    #[test]
    fn fixed_size_binary_rejects_non_positive_length() {
        assert!(LogicalType::fixed_size_binary(0).is_err());
        assert!(LogicalType::fixed_size_binary(-1).is_err());
        assert!(LogicalType::FixedSizeBinary(0).to_arrow_type().is_err());
    }

    #[test]
    fn unsupported_arrow_types_return_error() {
        assert!(matches!(
            LogicalType::from_arrow_type(&DataType::Timestamp(
                TimeUnit::Microsecond,
                Some("UTC".into()),
            )),
            Err(TypeError::UnsupportedArrowType { .. })
        ));
        assert!(matches!(
            LogicalType::from_arrow_type(&DataType::Float16),
            Err(TypeError::UnsupportedArrowType { .. })
        ));
    }

    #[test]
    fn unknown_logical_metadata_tag_is_rejected() {
        let mut meta = HashMap::new();
        meta.insert(
            LOGICAL_TYPE_METADATA_KEY.to_owned(),
            "unknown_tag".to_owned(),
        );
        let field = Field::new("col", DataType::Utf8, true).with_metadata(meta);
        let err = LogicalType::from_arrow_field(&field)
            .expect_err("unknown logical metadata tag must be rejected");
        assert!(matches!(
            err,
            TypeError::InvalidLogicalMetadata { ref metadata, .. } if metadata == "unknown_tag"
        ));
        assert!(err.to_string().contains("unknown_tag"));
    }

    #[test]
    fn display_formats_every_canonical_logical_type() {
        let cases = [
            (LogicalType::Boolean, "boolean"),
            (LogicalType::Int8, "int8"),
            (LogicalType::Int16, "int16"),
            (LogicalType::Int32, "int32"),
            (LogicalType::Int64, "int64"),
            (LogicalType::UInt8, "uint8"),
            (LogicalType::Float32, "float32"),
            (LogicalType::Float64, "float64"),
            (
                LogicalType::Decimal {
                    precision: 18,
                    scale: 4,
                },
                "decimal(18,4)",
            ),
            (LogicalType::Utf8, "utf8"),
            (LogicalType::LargeUtf8, "large_utf8"),
            (LogicalType::Binary, "binary"),
            (LogicalType::LargeBinary, "large_binary"),
            (LogicalType::FixedSizeBinary(16), "fixed_size_binary(16)"),
            (LogicalType::Date32, "date32"),
            (LogicalType::Time64Nanosecond, "time64_ns"),
            (LogicalType::TimestampMicrosecond, "timestamp_us"),
            (LogicalType::TimestampNanosecond, "timestamp_ns"),
            (LogicalType::Uuid, "uuid"),
            (LogicalType::List(Box::new(LogicalType::Utf8)), "list<utf8>"),
            (LogicalType::List(Box::new(LogicalType::Uuid)), "list<uuid>"),
        ];
        for (logical, expected) in cases {
            assert_eq!(logical.to_string(), expected);
        }
    }

    #[test]
    fn list_logical_type_round_trips_through_arrow_field_including_uuid_metadata() {
        let cases = [
            LogicalType::list(LogicalType::Utf8).expect("list utf8"),
            LogicalType::list(LogicalType::Int32).expect("list int32"),
            LogicalType::list(LogicalType::Uuid).expect("list uuid"),
            LogicalType::list(LogicalType::FixedSizeBinary(16)).expect("list bin16"),
            LogicalType::list(LogicalType::decimal(18, 4).expect("dec")).expect("list dec"),
        ];

        for logical in cases {
            let field = logical
                .to_arrow_field("col", true)
                .expect("list arrow field");
            assert!(matches!(field.data_type(), DataType::List(_)));
            let recovered =
                LogicalType::from_arrow_field(&field).expect("recover list logical type");
            assert_eq!(recovered, logical);
        }

        // Verify invalid inner element types are rejected.
        assert!(LogicalType::list(LogicalType::FixedSizeBinary(0)).is_err());
        assert!(
            LogicalType::List(Box::new(LogicalType::Decimal {
                precision: 0,
                scale: 0,
            }))
            .to_arrow_field("bad", true)
            .is_err()
        );

        // Verify nested 2D+ lists are rejected across constructor, validate, and Arrow conversion.
        let one_d = LogicalType::list(LogicalType::Utf8).expect("1D list");
        assert_eq!(
            LogicalType::list(one_d.clone()),
            Err(TypeError::NestedListUnsupported)
        );
        let manual_nested = LogicalType::List(Box::new(one_d));
        assert_eq!(
            manual_nested.validate(),
            Err(TypeError::NestedListUnsupported)
        );
        assert_eq!(
            manual_nested.to_arrow_type(),
            Err(TypeError::NestedListUnsupported)
        );
        assert_eq!(manual_nested.to_string(), "list<list<...>>");

        let nested_arrow = DataType::List(Arc::new(Field::new(
            "item",
            DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
            true,
        )));
        assert_eq!(
            LogicalType::from_arrow_type(&nested_arrow),
            Err(TypeError::NestedListUnsupported)
        );
    }
}
