//! Logical types and their one-to-one Arrow representation.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use arrow::datatypes::{DataType, Field, TimeUnit};

use crate::TypeError;

/// Arrow field metadata key that records the logical type when the Arrow type alone is ambiguous
/// (for example a UUID stored as `FixedSizeBinary(16)`). Its value is the [`fmt::Display`] form of
/// the logical type.
pub const LOGICAL_TYPE_METADATA_KEY: &str = "unbak.logical_type";

/// Largest precision a `Decimal128` can hold.
const MAX_DECIMAL128_PRECISION: u8 = 38;

/// Byte order of a 16-byte UUID value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum UuidByteOrder {
    /// SQL Server `uniqueidentifier` on-disk order: the first three groups are little-endian,
    /// the last two big-endian. This is **not** RFC 4122 order, so it is never tagged as Arrow's
    /// `arrow.uuid` extension type.
    MssqlMixedEndian,
    /// RFC 4122 / RFC 9562 big-endian order.
    Rfc4122,
}

/// A logical column type: what a value means, independent of any source or sink.
///
/// Each variant has exactly one Arrow representation ([`LogicalType::to_arrow`]). Variants with
/// parameters are validated by [`LogicalType::validate`]; the constructors
/// [`LogicalType::decimal`] and friends validate for you.
///
/// ```
/// use unbak_types::LogicalType;
/// use arrow::datatypes::DataType;
///
/// let money = LogicalType::decimal(19, 4)?;
/// assert_eq!(money.to_arrow(), DataType::Decimal128(19, 4));
/// # Ok::<(), unbak_types::TypeError>(())
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum LogicalType {
    /// `true` / `false`. Arrow `Boolean`.
    Boolean,
    /// Signed 8-bit integer. Arrow `Int8`.
    Int8,
    /// Signed 16-bit integer. Arrow `Int16`.
    Int16,
    /// Signed 32-bit integer. Arrow `Int32`.
    Int32,
    /// Signed 64-bit integer. Arrow `Int64`.
    Int64,
    /// Unsigned 8-bit integer. Arrow `UInt8`.
    UInt8,
    /// Unsigned 16-bit integer. Arrow `UInt16`.
    UInt16,
    /// Unsigned 32-bit integer. Arrow `UInt32`.
    UInt32,
    /// Unsigned 64-bit integer. Arrow `UInt64`.
    UInt64,
    /// IEEE 754 single precision. Arrow `Float32`.
    Float32,
    /// IEEE 754 double precision. Arrow `Float64`.
    Float64,
    /// Exact decimal with `precision` digits (1..=38), `scale` of them after the point
    /// (0..=precision). Arrow `Decimal128(precision, scale)`.
    Decimal {
        /// Total number of digits.
        precision: u8,
        /// Digits after the decimal point.
        scale: u8,
    },
    /// Calendar date. Arrow `Date32` (days since 1970-01-01).
    Date,
    /// Time of day. Arrow `Time64(unit)`; `unit` is `Microsecond` or `Nanosecond`.
    Time {
        /// Resolution.
        unit: TimeUnit,
    },
    /// Point in time, optionally with a time zone. Arrow `Timestamp(unit, timezone)`.
    Timestamp {
        /// Resolution.
        unit: TimeUnit,
        /// IANA name or fixed offset; `None` is a local ("wall clock") timestamp.
        timezone: Option<Arc<str>>,
    },
    /// UTF-8 text. Arrow `Utf8`.
    Utf8,
    /// Variable-length bytes. Arrow `Binary`.
    Binary,
    /// Fixed-length bytes (width 1..). Arrow `FixedSizeBinary(width)`.
    FixedBinary {
        /// Width in bytes.
        width: i32,
    },
    /// 16-byte UUID in the given byte order. Arrow `FixedSizeBinary(16)`, tagged with
    /// [`LOGICAL_TYPE_METADATA_KEY`] so sinks can tell it apart from plain bytes.
    Uuid(UuidByteOrder),
}

impl LogicalType {
    /// A validated [`LogicalType::Decimal`].
    ///
    /// # Errors
    /// [`TypeError::InvalidParameter`] if `precision` is not in 1..=38 or `scale > precision`.
    pub fn decimal(precision: u8, scale: u8) -> Result<Self, TypeError> {
        let t = Self::Decimal { precision, scale };
        t.validate()?;
        Ok(t)
    }

    /// Checks the parameters of this type.
    ///
    /// # Errors
    /// [`TypeError::InvalidParameter`] when a parameter is out of range.
    pub fn validate(&self) -> Result<(), TypeError> {
        match self {
            Self::Decimal { precision, scale } => {
                if *precision == 0 || *precision > MAX_DECIMAL128_PRECISION {
                    return Err(TypeError::invalid("decimal", "precision must be 1..=38"));
                }
                if scale > precision {
                    return Err(TypeError::invalid("decimal", "scale must be <= precision"));
                }
                Ok(())
            }
            Self::Time { unit } => match unit {
                TimeUnit::Microsecond | TimeUnit::Nanosecond => Ok(()),
                TimeUnit::Second | TimeUnit::Millisecond => Err(TypeError::invalid(
                    "time",
                    "unit must be microsecond or nanosecond",
                )),
            },
            Self::FixedBinary { width } if *width <= 0 => {
                Err(TypeError::invalid("fixed_binary", "width must be positive"))
            }
            _ => Ok(()),
        }
    }

    /// The Arrow type that carries values of this logical type.
    #[must_use]
    pub fn to_arrow(&self) -> DataType {
        match self {
            Self::Boolean => DataType::Boolean,
            Self::Int8 => DataType::Int8,
            Self::Int16 => DataType::Int16,
            Self::Int32 => DataType::Int32,
            Self::Int64 => DataType::Int64,
            Self::UInt8 => DataType::UInt8,
            Self::UInt16 => DataType::UInt16,
            Self::UInt32 => DataType::UInt32,
            Self::UInt64 => DataType::UInt64,
            Self::Float32 => DataType::Float32,
            Self::Float64 => DataType::Float64,
            Self::Decimal { precision, scale } => {
                // scale <= precision <= 38, so it always fits in i8.
                DataType::Decimal128(*precision, i8::try_from(*scale).unwrap_or(i8::MAX))
            }
            Self::Date => DataType::Date32,
            Self::Time { unit } => DataType::Time64(*unit),
            Self::Timestamp { unit, timezone } => DataType::Timestamp(*unit, timezone.clone()),
            Self::Utf8 => DataType::Utf8,
            Self::Binary => DataType::Binary,
            Self::FixedBinary { width } => DataType::FixedSizeBinary(*width),
            Self::Uuid(_) => DataType::FixedSizeBinary(16),
        }
    }

    /// An Arrow field of this type, with [`LOGICAL_TYPE_METADATA_KEY`] set so that
    /// [`LogicalType::from_arrow_field`] can recover the exact logical type.
    #[must_use]
    pub fn arrow_field(&self, name: impl Into<String>, nullable: bool) -> Field {
        let metadata = HashMap::from([(LOGICAL_TYPE_METADATA_KEY.to_owned(), self.to_string())]);
        Field::new(name, self.to_arrow(), nullable).with_metadata(metadata)
    }

    /// Recovers the logical type of an Arrow field.
    ///
    /// The UUID marker in the field metadata is honoured; otherwise the Arrow type decides.
    ///
    /// # Errors
    /// [`TypeError::Unsupported`] if the Arrow type has no logical counterpart, and
    /// [`TypeError::InvalidParameter`] if its parameters are out of range.
    pub fn from_arrow_field(field: &Field) -> Result<Self, TypeError> {
        let marker = field
            .metadata()
            .get(LOGICAL_TYPE_METADATA_KEY)
            .map(String::as_str);
        if field.data_type() == &DataType::FixedSizeBinary(16) {
            match marker {
                Some(UUID_MSSQL) => return Ok(Self::Uuid(UuidByteOrder::MssqlMixedEndian)),
                Some(UUID_RFC4122) => return Ok(Self::Uuid(UuidByteOrder::Rfc4122)),
                _ => {}
            }
        }
        Self::from_arrow(field.data_type())
    }

    /// Maps an Arrow type to its logical type (`FixedSizeBinary(16)` becomes
    /// [`LogicalType::FixedBinary`]; use [`LogicalType::from_arrow_field`] to recover UUIDs).
    ///
    /// # Errors
    /// [`TypeError::Unsupported`] or [`TypeError::InvalidParameter`].
    pub fn from_arrow(data_type: &DataType) -> Result<Self, TypeError> {
        let t = match data_type {
            DataType::Boolean => Self::Boolean,
            DataType::Int8 => Self::Int8,
            DataType::Int16 => Self::Int16,
            DataType::Int32 => Self::Int32,
            DataType::Int64 => Self::Int64,
            DataType::UInt8 => Self::UInt8,
            DataType::UInt16 => Self::UInt16,
            DataType::UInt32 => Self::UInt32,
            DataType::UInt64 => Self::UInt64,
            DataType::Float32 => Self::Float32,
            DataType::Float64 => Self::Float64,
            DataType::Decimal128(precision, scale) => {
                let scale = u8::try_from(*scale)
                    .map_err(|_| TypeError::invalid("decimal", "negative scale"))?;
                Self::Decimal {
                    precision: *precision,
                    scale,
                }
            }
            DataType::Date32 => Self::Date,
            DataType::Time64(unit) => Self::Time { unit: *unit },
            DataType::Timestamp(unit, timezone) => Self::Timestamp {
                unit: *unit,
                timezone: timezone.clone(),
            },
            DataType::Utf8 => Self::Utf8,
            DataType::Binary => Self::Binary,
            DataType::FixedSizeBinary(width) => Self::FixedBinary { width: *width },
            other => return Err(TypeError::unsupported("arrow", other.to_string())),
        };
        t.validate()?;
        Ok(t)
    }
}

const UUID_MSSQL: &str = "uuid(mssql)";
const UUID_RFC4122: &str = "uuid(rfc4122)";

fn unit_name(unit: TimeUnit) -> &'static str {
    match unit {
        TimeUnit::Second => "s",
        TimeUnit::Millisecond => "ms",
        TimeUnit::Microsecond => "us",
        TimeUnit::Nanosecond => "ns",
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
            Self::UInt16 => f.write_str("uint16"),
            Self::UInt32 => f.write_str("uint32"),
            Self::UInt64 => f.write_str("uint64"),
            Self::Float32 => f.write_str("float32"),
            Self::Float64 => f.write_str("float64"),
            Self::Decimal { precision, scale } => write!(f, "decimal({precision},{scale})"),
            Self::Date => f.write_str("date"),
            Self::Time { unit } => write!(f, "time({})", unit_name(*unit)),
            Self::Timestamp { unit, timezone } => match timezone {
                Some(tz) => write!(f, "timestamp({},{tz})", unit_name(*unit)),
                None => write!(f, "timestamp({})", unit_name(*unit)),
            },
            Self::Utf8 => f.write_str("utf8"),
            Self::Binary => f.write_str("binary"),
            Self::FixedBinary { width } => write!(f, "fixed_binary({width})"),
            Self::Uuid(UuidByteOrder::MssqlMixedEndian) => f.write_str(UUID_MSSQL),
            Self::Uuid(UuidByteOrder::Rfc4122) => f.write_str(UUID_RFC4122),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_rejects_out_of_range_parameters() {
        assert!(LogicalType::decimal(0, 0).is_err());
        assert!(LogicalType::decimal(39, 0).is_err());
        assert!(LogicalType::decimal(5, 6).is_err());
        assert!(LogicalType::decimal(38, 38).is_ok());
    }

    #[test]
    fn time_requires_sub_millisecond_unit() {
        assert!(
            LogicalType::Time {
                unit: TimeUnit::Second
            }
            .validate()
            .is_err()
        );
        assert!(
            LogicalType::Time {
                unit: TimeUnit::Nanosecond
            }
            .validate()
            .is_ok()
        );
    }

    #[test]
    fn uuid_round_trips_through_field_metadata() {
        let t = LogicalType::Uuid(UuidByteOrder::MssqlMixedEndian);
        let field = t.arrow_field("id", false);
        assert_eq!(field.data_type(), &DataType::FixedSizeBinary(16));
        assert_eq!(LogicalType::from_arrow_field(&field), Ok(t));
    }

    #[test]
    fn plain_fixed_size_binary_16_is_not_a_uuid() {
        let field = Field::new("b", DataType::FixedSizeBinary(16), true);
        assert_eq!(
            LogicalType::from_arrow_field(&field),
            Ok(LogicalType::FixedBinary { width: 16 })
        );
    }

    #[test]
    fn unsupported_arrow_type_is_reported() {
        assert!(matches!(
            LogicalType::from_arrow(&DataType::LargeUtf8),
            Err(TypeError::Unsupported { .. })
        ));
        assert!(LogicalType::from_arrow(&DataType::Decimal128(10, -2)).is_err());
    }

    #[test]
    fn display_is_stable() {
        let t = LogicalType::Timestamp {
            unit: TimeUnit::Nanosecond,
            timezone: None,
        };
        assert_eq!(t.to_string(), "timestamp(ns)");
        assert_eq!(
            LogicalType::decimal(19, 4).map(|d| d.to_string()),
            Ok("decimal(19,4)".to_owned())
        );
    }
}
