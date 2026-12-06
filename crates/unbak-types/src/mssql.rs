//! The canonical SQL Server type mapping (ADR 0011).
//!
//! The `.bak` decoder (`source-mssql-bak`) and the backup test factory's oracle export
//! (`unbak-testkit`) both build Arrow data with exactly this mapping, so their outputs can be
//! compared cell by cell. **Do not change a row without a new ADR.**
//!
//! | SQL Server | Logical | Arrow |
//! |---|---|---|
//! | `int` | `Int32` | `Int32` |
//! | `bigint` | `Int64` | `Int64` |
//! | `smallint` | `Int16` | `Int16` |
//! | `tinyint` | `UInt8` | `UInt8` |
//! | `bit` | `Boolean` | `Boolean` |
//! | `decimal(p,s)`, `numeric(p,s)` | `Decimal(p,s)` | `Decimal128(p,s)` |
//! | `money` | `Decimal(19,4)` | `Decimal128(19,4)` |
//! | `smallmoney` | `Decimal(10,4)` | `Decimal128(10,4)` |
//! | `float` (= `float(25..=53)`) | `Float64` | `Float64` |
//! | `real` (= `float(1..=24)`) | `Float32` | `Float32` |
//! | `date` | `Date` | `Date32` |
//! | `time(n)` | `Time(ns)` | `Time64(Nanosecond)` |
//! | `datetime2(n)`, `datetime`, `smalldatetime` | `Timestamp(ns)` | `Timestamp(Nanosecond, None)` |
//! | `char`, `varchar`, `nchar`, `nvarchar` (not `max`) | `Utf8` | `Utf8` |
//! | `binary`, `varbinary` (not `max`) | `Binary` | `Binary` |
//! | `uniqueidentifier` | `Uuid(MssqlMixedEndian)` | `FixedSizeBinary(16)` |
//!
//! Value rules that go with the mapping:
//!
//! - SQL `NULL` is an Arrow null (validity bit), in every type.
//! - `char` / `nchar` keep their trailing pad spaces; nothing is trimmed.
//! - `datetime2`, `datetime` and `smalldatetime` values are the value of SQL Server's own
//!   `CAST(x AS datetime2(7))`, as nanoseconds since 1970-01-01 with no time zone. A 64-bit
//!   nanosecond timestamp only covers about 1677-09-21 to 2262-04-11, so P0 factory data stays
//!   within [`P0_MIN_YEAR`]..=[`P0_MAX_YEAR`]. Full-range representation is an open ADR item.
//! - `uniqueidentifier` bytes are copied in SQL Server's on-disk (mixed-endian) order.
//!
//! Out of the P0 canonical set (they return [`TypeError::Unsupported`]): `datetimeoffset`,
//! the `(max)` LOB forms, `text`, `ntext`, `image`, `xml`, `sql_variant`, CLR types
//! (`hierarchyid`, `geometry`, `geography`), `timestamp`/`rowversion` and alias types.
//!
//! ```
//! use unbak_types::{LogicalType, NativeType, TypeMapper, TimeUnit};
//! use unbak_types::mssql::MssqlTypeMapper;
//!
//! let t = MssqlTypeMapper.to_logical(&NativeType::new("datetime2").with_scale(3))?;
//! assert_eq!(t, LogicalType::Timestamp { unit: TimeUnit::Nanosecond, timezone: None });
//! # Ok::<(), unbak_types::TypeError>(())
//! ```

use arrow::datatypes::TimeUnit;

use crate::{LogicalType, NativeLength, NativeType, TypeError, TypeMapper, UuidByteOrder};

/// The type system name used as the registry key.
pub const SYSTEM: &str = "mssql";

/// Earliest year the P0 factory generates for `datetime2`/`datetime`/`smalldatetime` values.
pub const P0_MIN_YEAR: i32 = 1678;

/// Latest year the P0 factory generates for `datetime2`/`datetime`/`smalldatetime` values.
pub const P0_MAX_YEAR: i32 = 2261;

/// Default precision of `decimal`/`numeric` when none is declared.
const DEFAULT_DECIMAL_PRECISION: u8 = 18;
/// Largest SQL Server decimal precision.
const MAX_DECIMAL_PRECISION: u8 = 38;
/// Largest fractional-second scale of `time(n)` / `datetime2(n)`.
const MAX_FRACTIONAL_SCALE: u8 = 7;
/// `float(n)` with `n` up to this value is stored as `real`.
const MAX_REAL_FLOAT_PRECISION: u8 = 24;
/// Largest `float(n)` precision.
const MAX_FLOAT_PRECISION: u8 = 53;
/// Largest declared length of `char`/`varchar`/`binary`/`varbinary`, in bytes.
const MAX_BYTE_LENGTH: u32 = 8000;
/// Largest declared length of `nchar`/`nvarchar`, in characters.
const MAX_NCHAR_LENGTH: u32 = 4000;

/// The canonical SQL Server → logical mapping. Source side only; [`TypeMapper::to_native`]
/// is unsupported.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MssqlTypeMapper;

impl TypeMapper for MssqlTypeMapper {
    fn system(&self) -> &str {
        SYSTEM
    }

    fn to_logical(&self, native: &NativeType) -> Result<LogicalType, TypeError> {
        match native.name() {
            "int" => Ok(LogicalType::Int32),
            "bigint" => Ok(LogicalType::Int64),
            "smallint" => Ok(LogicalType::Int16),
            "tinyint" => Ok(LogicalType::UInt8),
            "bit" => Ok(LogicalType::Boolean),
            "decimal" | "numeric" => decimal(native),
            "money" => LogicalType::decimal(19, 4),
            "smallmoney" => LogicalType::decimal(10, 4),
            "float" => float(native),
            "real" => Ok(LogicalType::Float32),
            "date" => Ok(LogicalType::Date),
            "time" => {
                fractional_scale(native)?;
                Ok(LogicalType::Time {
                    unit: TimeUnit::Nanosecond,
                })
            }
            "datetime2" => {
                fractional_scale(native)?;
                Ok(nanos_timestamp())
            }
            "datetime" | "smalldatetime" => Ok(nanos_timestamp()),
            "char" | "varchar" => {
                in_row_length(native, MAX_BYTE_LENGTH)?;
                Ok(LogicalType::Utf8)
            }
            "nchar" | "nvarchar" => {
                in_row_length(native, MAX_NCHAR_LENGTH)?;
                Ok(LogicalType::Utf8)
            }
            "binary" | "varbinary" => {
                in_row_length(native, MAX_BYTE_LENGTH)?;
                Ok(LogicalType::Binary)
            }
            "uniqueidentifier" => Ok(LogicalType::Uuid(UuidByteOrder::MssqlMixedEndian)),
            _ => Err(TypeError::unsupported(SYSTEM, native.to_string())),
        }
    }
}

fn nanos_timestamp() -> LogicalType {
    LogicalType::Timestamp {
        unit: TimeUnit::Nanosecond,
        timezone: None,
    }
}

fn decimal(native: &NativeType) -> Result<LogicalType, TypeError> {
    let precision = native.precision().unwrap_or(DEFAULT_DECIMAL_PRECISION);
    let scale = native.scale().unwrap_or(0);
    if precision == 0 || precision > MAX_DECIMAL_PRECISION {
        return Err(TypeError::invalid(
            native.to_string(),
            "precision must be 1..=38",
        ));
    }
    if scale > precision {
        return Err(TypeError::invalid(
            native.to_string(),
            "scale must be <= precision",
        ));
    }
    LogicalType::decimal(precision, scale)
}

fn float(native: &NativeType) -> Result<LogicalType, TypeError> {
    match native.precision() {
        None => Ok(LogicalType::Float64),
        Some(0) => Err(TypeError::invalid(
            native.to_string(),
            "precision must be 1..=53",
        )),
        // SQL Server stores float(1..=24) as real.
        Some(n) if n <= MAX_REAL_FLOAT_PRECISION => Ok(LogicalType::Float32),
        Some(n) if n <= MAX_FLOAT_PRECISION => Ok(LogicalType::Float64),
        Some(_) => Err(TypeError::invalid(
            native.to_string(),
            "precision must be 1..=53",
        )),
    }
}

fn fractional_scale(native: &NativeType) -> Result<(), TypeError> {
    match native.scale() {
        Some(n) if n > MAX_FRACTIONAL_SCALE => Err(TypeError::invalid(
            native.to_string(),
            "fractional-second scale must be 0..=7",
        )),
        _ => Ok(()),
    }
}

fn in_row_length(native: &NativeType, max: u32) -> Result<(), TypeError> {
    match native.length() {
        None => Ok(()),
        Some(NativeLength::Max) => Err(TypeError::unsupported(SYSTEM, native.to_string())),
        Some(NativeLength::Fixed(n)) if n == 0 || n > max => Err(TypeError::invalid(
            native.to_string(),
            format!("length must be 1..={max}"),
        )),
        Some(NativeLength::Fixed(_)) => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::datatypes::DataType;

    fn arrow_of(native: NativeType) -> Result<DataType, TypeError> {
        MssqlTypeMapper.to_logical(&native).map(|t| t.to_arrow())
    }

    #[test]
    fn canonical_mapping_matches_adr_0011() {
        let ts = DataType::Timestamp(TimeUnit::Nanosecond, None);
        let cases = [
            (NativeType::new("int"), DataType::Int32),
            (NativeType::new("bigint"), DataType::Int64),
            (NativeType::new("smallint"), DataType::Int16),
            (NativeType::new("tinyint"), DataType::UInt8),
            (NativeType::new("bit"), DataType::Boolean),
            (
                NativeType::new("decimal").with_precision(18).with_scale(2),
                DataType::Decimal128(18, 2),
            ),
            (
                NativeType::new("numeric").with_precision(38).with_scale(10),
                DataType::Decimal128(38, 10),
            ),
            (NativeType::new("decimal"), DataType::Decimal128(18, 0)),
            (NativeType::new("money"), DataType::Decimal128(19, 4)),
            (NativeType::new("smallmoney"), DataType::Decimal128(10, 4)),
            (NativeType::new("float"), DataType::Float64),
            (
                NativeType::new("float").with_precision(53),
                DataType::Float64,
            ),
            (
                NativeType::new("float").with_precision(24),
                DataType::Float32,
            ),
            (NativeType::new("real"), DataType::Float32),
            (NativeType::new("date"), DataType::Date32),
            (
                NativeType::new("time").with_scale(0),
                DataType::Time64(TimeUnit::Nanosecond),
            ),
            (
                NativeType::new("time"),
                DataType::Time64(TimeUnit::Nanosecond),
            ),
            (NativeType::new("datetime2").with_scale(7), ts.clone()),
            (NativeType::new("datetime2").with_scale(0), ts.clone()),
            (NativeType::new("datetime"), ts.clone()),
            (NativeType::new("smalldatetime"), ts),
            (
                NativeType::new("char").with_length(NativeLength::Fixed(10)),
                DataType::Utf8,
            ),
            (
                NativeType::new("varchar").with_length(NativeLength::Fixed(8000)),
                DataType::Utf8,
            ),
            (
                NativeType::new("nchar").with_length(NativeLength::Fixed(1)),
                DataType::Utf8,
            ),
            (
                NativeType::new("nvarchar").with_length(NativeLength::Fixed(4000)),
                DataType::Utf8,
            ),
            (
                NativeType::new("binary").with_length(NativeLength::Fixed(16)),
                DataType::Binary,
            ),
            (
                NativeType::new("varbinary").with_length(NativeLength::Fixed(100)),
                DataType::Binary,
            ),
            (
                NativeType::new("uniqueidentifier"),
                DataType::FixedSizeBinary(16),
            ),
        ];
        for (native, expected) in cases {
            assert_eq!(arrow_of(native.clone()), Ok(expected), "{native}");
        }
    }

    #[test]
    fn uniqueidentifier_is_tagged_with_mssql_byte_order() {
        assert_eq!(
            MssqlTypeMapper.to_logical(&NativeType::new("UNIQUEIDENTIFIER")),
            Ok(LogicalType::Uuid(UuidByteOrder::MssqlMixedEndian))
        );
    }

    #[test]
    fn out_of_p0_types_are_unsupported() {
        let out = [
            NativeType::new("datetimeoffset").with_scale(7),
            NativeType::new("varchar").with_length(NativeLength::Max),
            NativeType::new("nvarchar").with_length(NativeLength::Max),
            NativeType::new("varbinary").with_length(NativeLength::Max),
            NativeType::new("text"),
            NativeType::new("ntext"),
            NativeType::new("image"),
            NativeType::new("xml"),
            NativeType::new("sql_variant"),
            NativeType::new("hierarchyid"),
            NativeType::new("geography"),
            NativeType::new("geometry"),
            NativeType::new("timestamp"),
            NativeType::new("rowversion"),
            NativeType::new("sysname"),
        ];
        for native in out {
            assert!(
                matches!(
                    MssqlTypeMapper.to_logical(&native),
                    Err(TypeError::Unsupported { .. })
                ),
                "{native}"
            );
        }
    }

    #[test]
    fn invalid_parameters_are_rejected() {
        let bad = [
            NativeType::new("decimal").with_precision(39),
            NativeType::new("decimal").with_precision(0),
            NativeType::new("decimal").with_precision(5).with_scale(6),
            NativeType::new("float").with_precision(0),
            NativeType::new("float").with_precision(54),
            NativeType::new("time").with_scale(8),
            NativeType::new("datetime2").with_scale(8),
            NativeType::new("varchar").with_length(NativeLength::Fixed(8001)),
            NativeType::new("nvarchar").with_length(NativeLength::Fixed(4001)),
            NativeType::new("binary").with_length(NativeLength::Fixed(0)),
        ];
        for native in bad {
            assert!(
                matches!(
                    MssqlTypeMapper.to_logical(&native),
                    Err(TypeError::InvalidParameter { .. })
                ),
                "{native}"
            );
        }
    }

    #[test]
    fn sink_direction_is_unsupported() {
        assert!(MssqlTypeMapper.to_native(&LogicalType::Int32).is_err());
    }
}
