//! Canonical P0 SQL Server (`mssql`) native-to-logical type mapper.

use crate::error::TypeError;
use crate::logical::LogicalType;
use crate::mapper::{NativeType, TypeMapper};

/// Maximum inline byte length for fixed and variable-length SQL Server non-LOB columns.
const MAX_INLINE_BYTES: i32 = 8000;

/// Default precision for SQL Server `decimal`/`numeric` when omitted in DDL.
const DEFAULT_DECIMAL_PRECISION: u8 = 18;

/// Default scale for SQL Server `decimal`/`numeric` when omitted in DDL.
const DEFAULT_DECIMAL_SCALE: i8 = 0;

/// Canonical P0 SQL Server type mapper.
///
/// Maps supported SQL Server native types (case-insensitive, trimmed) into [`LogicalType`].
/// Unsupported types (`datetimeoffset`, `xml`, `hierarchyid`, `geometry`, `geography`,
/// `(max)` LOB columns, `text`, `ntext`, `image`, and unrecognized types) fail explicitly
/// with [`TypeError::Unsupported`].
#[derive(Debug, Default, Clone, Copy)]
pub struct MssqlTypeMapper;

impl TypeMapper for MssqlTypeMapper {
    fn kind(&self) -> &'static str {
        "mssql"
    }

    fn to_logical(&self, native: &NativeType) -> Result<LogicalType, TypeError> {
        let normalized = native.name.trim().to_ascii_lowercase();

        // Reject explicit "(max)" spellings in the type name.
        if normalized == "varchar(max)"
            || normalized == "nvarchar(max)"
            || normalized == "varbinary(max)"
        {
            return Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "LOB (max) types are not supported in P0",
            });
        }

        match normalized.as_str() {
            "bit" => Ok(LogicalType::Boolean),
            "tinyint" => Ok(LogicalType::UInt8),
            "smallint" => Ok(LogicalType::Int16),
            "int" => Ok(LogicalType::Int32),
            "bigint" => Ok(LogicalType::Int64),
            "real" => Ok(LogicalType::Float32),
            "float" => Ok(LogicalType::Float64),
            "decimal" | "numeric" => map_decimal(self.kind(), native),
            "money" => LogicalType::decimal(19, 4),
            "smallmoney" => LogicalType::decimal(10, 4),
            "char" | "varchar" | "nchar" | "nvarchar" => {
                validate_inline_length(self.kind(), native)?;
                Ok(LogicalType::Utf8)
            }
            "binary" => {
                validate_inline_length(self.kind(), native)?;
                match native.max_length {
                    Some(len) => LogicalType::fixed_size_binary(len),
                    None => Ok(LogicalType::Binary),
                }
            }
            "varbinary" => {
                validate_inline_length(self.kind(), native)?;
                Ok(LogicalType::Binary)
            }
            "uniqueidentifier" => Ok(LogicalType::Uuid),
            "date" => Ok(LogicalType::Date32),
            "time" => {
                validate_temporal_scale(self.kind(), native)?;
                Ok(LogicalType::Time64Nanosecond)
            }
            "datetime" | "smalldatetime" => Ok(LogicalType::TimestampMicrosecond),
            "datetime2" => {
                let scale = validate_temporal_scale(self.kind(), native)?;
                match scale {
                    Some(0..=6) => Ok(LogicalType::TimestampMicrosecond),
                    // SQL Server defaults `datetime2` to scale 7 (100ns precision).
                    Some(7) | None => Ok(LogicalType::TimestampNanosecond),
                    Some(_) => Err(TypeError::InvalidNativeType {
                        source_kind: self.kind(),
                        native_type: native.name.clone(),
                        reason: "temporal scale must be in 0..=7",
                    }),
                }
            }
            "datetimeoffset" => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "datetimeoffset is not supported in P0",
            }),
            "xml" => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "xml is not supported in P0",
            }),
            "hierarchyid" | "geometry" | "geography" => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "CLR spatial/hierarchy types are not supported in P0",
            }),
            "text" | "ntext" | "image" => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "legacy LOB types are not supported in P0",
            }),
            _ => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "unrecognized or unsupported SQL Server type",
            }),
        }
    }
}

fn map_decimal(source_kind: &'static str, native: &NativeType) -> Result<LogicalType, TypeError> {
    match (native.precision, native.scale) {
        (Some(p), Some(s)) => LogicalType::decimal(p, s),
        (Some(p), None) => LogicalType::decimal(p, DEFAULT_DECIMAL_SCALE),
        (None, None) => LogicalType::decimal(DEFAULT_DECIMAL_PRECISION, DEFAULT_DECIMAL_SCALE),
        (None, Some(_)) => Err(TypeError::InvalidNativeType {
            source_kind,
            native_type: native.name.clone(),
            reason: "decimal scale provided without precision",
        }),
    }
}

fn validate_inline_length(source_kind: &'static str, native: &NativeType) -> Result<(), TypeError> {
    if let Some(len) = native.max_length {
        if len == -1 {
            return Err(TypeError::Unsupported {
                source_kind,
                native_type: native.name.clone(),
                reason: "LOB (max) types (max_length = -1) are not supported in P0",
            });
        }
        if !(1..=MAX_INLINE_BYTES).contains(&len) {
            return Err(TypeError::InvalidNativeType {
                source_kind,
                native_type: native.name.clone(),
                reason: "inline max_length must be in 1..=8000",
            });
        }
    }
    Ok(())
}

fn validate_temporal_scale(
    source_kind: &'static str,
    native: &NativeType,
) -> Result<Option<i8>, TypeError> {
    if let Some(scale) = native.scale {
        if !(0..=7).contains(&scale) {
            return Err(TypeError::InvalidNativeType {
                source_kind,
                native_type: native.name.clone(),
                reason: "temporal scale must be in 0..=7",
            });
        }
        return Ok(Some(scale));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_supported_types_map_exactly() {
        let m = MssqlTypeMapper;

        let cases: Vec<(NativeType, LogicalType)> = vec![
            (NativeType::new("bit"), LogicalType::Boolean),
            (NativeType::new("TINYINT"), LogicalType::UInt8),
            (NativeType::new("smallint"), LogicalType::Int16),
            (NativeType::new("int"), LogicalType::Int32),
            (NativeType::new("bigint"), LogicalType::Int64),
            (NativeType::new("real"), LogicalType::Float32),
            (NativeType::new("float"), LogicalType::Float64),
            (
                NativeType::new("decimal").with_precision_scale(18, 2),
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
            ),
            (
                NativeType::new("numeric").with_precision_scale(38, 10),
                LogicalType::Decimal {
                    precision: 38,
                    scale: 10,
                },
            ),
            (
                NativeType::new("decimal"),
                LogicalType::Decimal {
                    precision: 18,
                    scale: 0,
                },
            ),
            (
                NativeType::new("money"),
                LogicalType::Decimal {
                    precision: 19,
                    scale: 4,
                },
            ),
            (
                NativeType::new("smallmoney"),
                LogicalType::Decimal {
                    precision: 10,
                    scale: 4,
                },
            ),
            (
                NativeType::new("char").with_max_length(10),
                LogicalType::Utf8,
            ),
            (
                NativeType::new("varchar").with_max_length(255),
                LogicalType::Utf8,
            ),
            (
                NativeType::new("nchar").with_max_length(20),
                LogicalType::Utf8,
            ),
            (
                NativeType::new("nvarchar").with_max_length(4000),
                LogicalType::Utf8,
            ),
            (
                NativeType::new("binary").with_max_length(16),
                LogicalType::FixedSizeBinary(16),
            ),
            (NativeType::new("binary"), LogicalType::Binary),
            (
                NativeType::new("varbinary").with_max_length(128),
                LogicalType::Binary,
            ),
            (NativeType::new("uniqueidentifier"), LogicalType::Uuid),
            (NativeType::new("date"), LogicalType::Date32),
            (
                NativeType::new("time").with_scale(7),
                LogicalType::Time64Nanosecond,
            ),
            (
                NativeType::new("datetime"),
                LogicalType::TimestampMicrosecond,
            ),
            (
                NativeType::new("smalldatetime"),
                LogicalType::TimestampMicrosecond,
            ),
            (
                NativeType::new("datetime2").with_scale(6),
                LogicalType::TimestampMicrosecond,
            ),
            (
                NativeType::new("datetime2").with_scale(7),
                LogicalType::TimestampNanosecond,
            ),
            (
                NativeType::new("datetime2"),
                LogicalType::TimestampNanosecond,
            ),
        ];

        for (native, expected) in cases {
            let actual = m.to_logical(&native).expect("supported type");
            assert_eq!(actual, expected, "mismatch for native type {native:?}");
        }
    }

    #[test]
    fn unsupported_types_return_unsupported_error() {
        let m = MssqlTypeMapper;

        let unsupported = vec![
            NativeType::new("datetimeoffset"),
            NativeType::new("xml"),
            NativeType::new("hierarchyid"),
            NativeType::new("geometry"),
            NativeType::new("geography"),
            NativeType::new("text"),
            NativeType::new("ntext"),
            NativeType::new("image"),
            NativeType::new("varchar").with_max_length(-1),
            NativeType::new("nvarchar").with_max_length(-1),
            NativeType::new("varbinary").with_max_length(-1),
            NativeType::new("varchar(max)"),
            NativeType::new("NVARCHAR(MAX)"),
            NativeType::new("varbinary(max)"),
            NativeType::new("unknown_type"),
        ];

        for native in unsupported {
            let err = m.to_logical(&native).expect_err("must be unsupported");
            assert!(
                matches!(err, TypeError::Unsupported { .. }),
                "expected Unsupported for {native:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn invalid_parameters_return_validation_errors() {
        let m = MssqlTypeMapper;

        assert!(matches!(
            m.to_logical(&NativeType::new("decimal").with_precision_scale(39, 2)),
            Err(TypeError::InvalidDecimal { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("decimal").with_scale(2)),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("varchar").with_max_length(0)),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("varchar").with_max_length(8001)),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("datetime2").with_scale(8)),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("datetime2").with_scale(-1)),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("time").with_scale(8)),
            Err(TypeError::InvalidNativeType { .. })
        ));

        let mut prec_only = NativeType::new("decimal");
        prec_only.precision = Some(12);
        assert_eq!(
            m.to_logical(&prec_only).expect("precision-only decimal"),
            LogicalType::Decimal {
                precision: 12,
                scale: 0,
            }
        );
    }
}
