//! PostgreSQL native-to-logical [`TypeMapper`] implementation (`PostgresTypeMapper`).
//!
//! Maps PostgreSQL catalog type names (both `pg_type.typname` spellings such as `bool`, `int2`,
//! `int4`, `int8`, `float4`, `float8`, `bpchar`, `timestamptz` and SQL standard aliases such as
//! `boolean`, `smallint`, `integer`, `bigint`, `real`, `double precision`, `character varying`,
//! `timestamp with time zone`, including optional inline modifiers like `numeric(18, 4)` or
//! `varchar(255)`) into [`unbak_types::LogicalType`].

use unbak_types::{LogicalType, NativeType, TypeError, TypeMapper};

/// Default precision used when PostgreSQL `numeric` / `decimal` is declared without modifiers.
///
/// PostgreSQL unconstrained `numeric` permits arbitrary precision; `Decimal128(38, 10)` provides
/// up to 28 integer digits and 10 fractional digits within Arrow's 38-digit `Decimal128` bound.
pub const DEFAULT_NUMERIC_PRECISION: u8 = 38;

/// Default scale used when PostgreSQL `numeric` / `decimal` is declared without modifiers.
pub const DEFAULT_NUMERIC_SCALE: i8 = 10;

/// Maximum fractional-seconds precision supported by PostgreSQL `time`, `timestamp`, and
/// `timestamptz` (microsecond resolution: `0..=6`).
pub const MAX_PG_TEMPORAL_SCALE: i8 = 6;

/// Canonical PostgreSQL native-to-logical type mapper (`kind() == "postgres"`).
///
/// Registers cleanly into [`unbak_types::TypeMapperRegistry`] without modifying `unbak-types`.
#[derive(Debug, Default, Clone, Copy)]
pub struct PostgresTypeMapper;

impl TypeMapper for PostgresTypeMapper {
    fn kind(&self) -> &'static str {
        "postgres"
    }

    fn to_logical(&self, native: &NativeType) -> Result<LogicalType, TypeError> {
        let parsed = parse_type_name(self.kind(), &native.name)?;

        match parsed.base.as_str() {
            "bool" | "boolean" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Boolean)
            }
            "int2" | "smallint" | "smallserial" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Int16)
            }
            "int4" | "int" | "integer" | "serial" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Int32)
            }
            "int8" | "bigint" | "bigserial" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Int64)
            }
            "float4" | "real" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Float32)
            }
            "float8" | "double precision" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Float64)
            }
            "numeric" | "decimal" => map_numeric(self.kind(), native, &parsed),
            "text" | "name" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Utf8)
            }
            "varchar" | "character varying" | "bpchar" | "char" | "character" => {
                validate_char_length(self.kind(), native, &parsed)?;
                Ok(LogicalType::Utf8)
            }
            "bytea" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Binary)
            }
            "uuid" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Uuid)
            }
            "date" => {
                reject_unexpected_modifiers(self.kind(), native, &parsed)?;
                Ok(LogicalType::Date32)
            }
            "time" | "time without time zone" => {
                validate_temporal_scale(self.kind(), native, &parsed)?;
                Ok(LogicalType::Time64Nanosecond)
            }
            "timestamp"
            | "timestamp without time zone"
            | "timestamptz"
            | "timestamp with time zone" => {
                validate_temporal_scale(self.kind(), native, &parsed)?;
                Ok(LogicalType::TimestampMicrosecond)
            }
            "json" | "jsonb" | "xml" => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "semi-structured PostgreSQL types (json/jsonb/xml) are not yet mapped",
            }),
            "timetz" | "time with time zone" | "interval" => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "timetz and interval types are not supported in LogicalType",
            }),
            "inet" | "cidr" | "macaddr" | "macaddr8" | "money" => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "PostgreSQL network and locale-dependent money types are not supported",
            }),
            other if other.ends_with("[]") || other.starts_with('_') => {
                Err(TypeError::Unsupported {
                    source_kind: self.kind(),
                    native_type: native.name.clone(),
                    reason: "PostgreSQL array types are not supported in LogicalType",
                })
            }
            _ => Err(TypeError::Unsupported {
                source_kind: self.kind(),
                native_type: native.name.clone(),
                reason: "unrecognized or unsupported PostgreSQL type",
            }),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct ParsedTypeName {
    base: String,
    args: Vec<i32>,
}

/// Normalize a PostgreSQL type name (case-insensitive, collapsed ASCII whitespace) and extract
/// optional parenthesized integer modifiers such as `numeric(18, 4)`, `varchar(255)`, or
/// `timestamp(6) with time zone`.
fn parse_type_name(source_kind: &'static str, raw: &str) -> Result<ParsedTypeName, TypeError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(TypeError::InvalidNativeType {
            source_kind,
            native_type: raw.to_owned(),
            reason: "type name must not be empty",
        });
    }

    if let Some(open_idx) = trimmed.find('(') {
        let Some(close_rel) = trimmed[open_idx..].find(')') else {
            return Err(TypeError::InvalidNativeType {
                source_kind,
                native_type: raw.to_owned(),
                reason: "unclosed parenthesized type modifier",
            });
        };
        let close_idx = open_idx + close_rel;
        let prefix = trimmed[..open_idx].trim();
        let inside = trimmed[open_idx + 1..close_idx].trim();
        let suffix = trimmed[close_idx + 1..].trim();

        if suffix.contains('(') || suffix.contains(')') {
            return Err(TypeError::InvalidNativeType {
                source_kind,
                native_type: raw.to_owned(),
                reason: "unexpected extra parentheses in type modifier",
            });
        }

        if inside.is_empty() {
            return Err(TypeError::InvalidNativeType {
                source_kind,
                native_type: raw.to_owned(),
                reason: "empty parenthesized type modifier",
            });
        }

        let mut args = Vec::new();
        for part in inside.split(',') {
            let val = part
                .trim()
                .parse::<i32>()
                .map_err(|_| TypeError::InvalidNativeType {
                    source_kind,
                    native_type: raw.to_owned(),
                    reason: "type modifier must be an integer",
                })?;
            args.push(val);
        }

        let combined = if suffix.is_empty() {
            collapse_ascii_ws(prefix)
        } else {
            collapse_ascii_ws(&format!("{prefix} {suffix}"))
        };

        Ok(ParsedTypeName {
            base: combined,
            args,
        })
    } else if trimmed.contains(')') {
        Err(TypeError::InvalidNativeType {
            source_kind,
            native_type: raw.to_owned(),
            reason: "unexpected closing parenthesis in type name",
        })
    } else {
        Ok(ParsedTypeName {
            base: collapse_ascii_ws(trimmed),
            args: Vec::new(),
        })
    }
}

fn collapse_ascii_ws(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for word in input.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&word.to_ascii_lowercase());
    }
    out
}

fn reject_unexpected_modifiers(
    source_kind: &'static str,
    native: &NativeType,
    parsed: &ParsedTypeName,
) -> Result<(), TypeError> {
    if !parsed.args.is_empty() {
        return Err(TypeError::InvalidNativeType {
            source_kind,
            native_type: native.name.clone(),
            reason: "type does not accept parenthesized modifiers",
        });
    }
    Ok(())
}

fn map_numeric(
    source_kind: &'static str,
    native: &NativeType,
    parsed: &ParsedTypeName,
) -> Result<LogicalType, TypeError> {
    let (inline_p, inline_s) = match parsed.args.as_slice() {
        [] => (None, None),
        [p] => {
            let p_u8 = u8::try_from(*p).map_err(|_| TypeError::InvalidDecimal {
                precision: 0,
                scale: 0,
                reason: "precision must be in 1..=38",
            })?;
            (Some(p_u8), Some(0_i8))
        }
        [p, s] => {
            let p_u8 = u8::try_from(*p).map_err(|_| TypeError::InvalidDecimal {
                precision: 0,
                scale: i8::try_from(*s).unwrap_or(-1),
                reason: "precision must be in 1..=38",
            })?;
            let s_i8 = i8::try_from(*s).map_err(|_| TypeError::InvalidDecimal {
                precision: p_u8,
                scale: -1,
                reason: "scale out of i8 range",
            })?;
            (Some(p_u8), Some(s_i8))
        }
        _ => {
            return Err(TypeError::InvalidNativeType {
                source_kind,
                native_type: native.name.clone(),
                reason: "numeric accepts at most two modifiers: (precision, scale)",
            });
        }
    };

    let precision = native.precision.or(inline_p);
    let scale = native.scale.or(inline_s);

    match (precision, scale) {
        (Some(p), Some(s)) => LogicalType::decimal(p, s),
        (Some(p), None) => LogicalType::decimal(p, 0),
        (None, None) => LogicalType::decimal(DEFAULT_NUMERIC_PRECISION, DEFAULT_NUMERIC_SCALE),
        (None, Some(_)) => Err(TypeError::InvalidNativeType {
            source_kind,
            native_type: native.name.clone(),
            reason: "numeric scale provided without precision",
        }),
    }
}

fn validate_char_length(
    source_kind: &'static str,
    native: &NativeType,
    parsed: &ParsedTypeName,
) -> Result<(), TypeError> {
    let inline_len = match parsed.args.as_slice() {
        [] => None,
        [len] => Some(*len),
        _ => {
            return Err(TypeError::InvalidNativeType {
                source_kind,
                native_type: native.name.clone(),
                reason: "character type accepts at most one length modifier",
            });
        }
    };

    let len = native.max_length.or(inline_len);
    if let Some(n) = len
        && n <= 0
    {
        return Err(TypeError::InvalidNativeType {
            source_kind,
            native_type: native.name.clone(),
            reason: "character length must be positive",
        });
    }
    Ok(())
}

fn validate_temporal_scale(
    source_kind: &'static str,
    native: &NativeType,
    parsed: &ParsedTypeName,
) -> Result<(), TypeError> {
    let inline_scale = match parsed.args.as_slice() {
        [] => None,
        [s] => {
            let s_i8 = i8::try_from(*s).map_err(|_| TypeError::InvalidNativeType {
                source_kind,
                native_type: native.name.clone(),
                reason: "temporal precision must be in 0..=6",
            })?;
            Some(s_i8)
        }
        _ => {
            return Err(TypeError::InvalidNativeType {
                source_kind,
                native_type: native.name.clone(),
                reason: "temporal type accepts at most one precision modifier",
            });
        }
    };

    let scale = native.scale.or(inline_scale);
    if let Some(s) = scale
        && !(0..=MAX_PG_TEMPORAL_SCALE).contains(&s)
    {
        return Err(TypeError::InvalidNativeType {
            source_kind,
            native_type: native.name.clone(),
            reason: "PostgreSQL temporal precision must be in 0..=6",
        });
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::sync::Arc;

    use unbak_types::TypeMapperRegistry;

    use super::*;

    #[test]
    fn canonical_postgres_types_map_cleanly() {
        let m = PostgresTypeMapper;
        assert_eq!(m.kind(), "postgres");

        let cases: Vec<(NativeType, LogicalType)> = vec![
            (NativeType::new("bool"), LogicalType::Boolean),
            (NativeType::new("BOOLEAN"), LogicalType::Boolean),
            (NativeType::new("int2"), LogicalType::Int16),
            (NativeType::new("smallint"), LogicalType::Int16),
            (NativeType::new("smallserial"), LogicalType::Int16),
            (NativeType::new("int4"), LogicalType::Int32),
            (NativeType::new("int"), LogicalType::Int32),
            (NativeType::new("INTEGER"), LogicalType::Int32),
            (NativeType::new("serial"), LogicalType::Int32),
            (NativeType::new("int8"), LogicalType::Int64),
            (NativeType::new("bigint"), LogicalType::Int64),
            (NativeType::new("bigserial"), LogicalType::Int64),
            (NativeType::new("float4"), LogicalType::Float32),
            (NativeType::new("real"), LogicalType::Float32),
            (NativeType::new("float8"), LogicalType::Float64),
            (NativeType::new("double   precision"), LogicalType::Float64),
            (
                NativeType::new("numeric").with_precision_scale(18, 4),
                LogicalType::Decimal {
                    precision: 18,
                    scale: 4,
                },
            ),
            (
                NativeType::new("decimal(12, 2)"),
                LogicalType::Decimal {
                    precision: 12,
                    scale: 2,
                },
            ),
            (
                NativeType::new("numeric(10)"),
                LogicalType::Decimal {
                    precision: 10,
                    scale: 0,
                },
            ),
            (
                NativeType::new("numeric"),
                LogicalType::Decimal {
                    precision: DEFAULT_NUMERIC_PRECISION,
                    scale: DEFAULT_NUMERIC_SCALE,
                },
            ),
            (NativeType::new("text"), LogicalType::Utf8),
            (
                NativeType::new("varchar").with_max_length(255),
                LogicalType::Utf8,
            ),
            (NativeType::new("character varying(64)"), LogicalType::Utf8),
            (NativeType::new("bpchar"), LogicalType::Utf8),
            (NativeType::new("char(2)"), LogicalType::Utf8),
            (NativeType::new("character(10)"), LogicalType::Utf8),
            (NativeType::new("bytea"), LogicalType::Binary),
            (NativeType::new("uuid"), LogicalType::Uuid),
            (NativeType::new("date"), LogicalType::Date32),
            (NativeType::new("time"), LogicalType::Time64Nanosecond),
            (
                NativeType::new("time(6) without time zone"),
                LogicalType::Time64Nanosecond,
            ),
            (
                NativeType::new("timestamp"),
                LogicalType::TimestampMicrosecond,
            ),
            (
                NativeType::new("timestamp(3) without time zone"),
                LogicalType::TimestampMicrosecond,
            ),
            (
                NativeType::new("timestamptz"),
                LogicalType::TimestampMicrosecond,
            ),
            (
                NativeType::new("timestamp(6) with time zone"),
                LogicalType::TimestampMicrosecond,
            ),
        ];

        for (native, expected) in cases {
            let actual = m.to_logical(&native).expect("supported postgres type");
            assert_eq!(actual, expected, "mismatch for {native:?}");
        }
    }

    #[test]
    fn registers_into_type_mapper_registry_without_core_changes() {
        let mut reg = TypeMapperRegistry::with_builtins();
        assert!(reg.register(Arc::new(PostgresTypeMapper)).is_none());
        let mapper = reg.get("postgres").expect("postgres mapper registered");
        assert_eq!(mapper.kind(), "postgres");
        assert_eq!(
            mapper
                .to_logical(&NativeType::new("timestamptz"))
                .expect("timestamptz"),
            LogicalType::TimestampMicrosecond
        );
    }

    #[test]
    fn unsupported_and_invalid_postgres_types_fail_explicitly() {
        let m = PostgresTypeMapper;

        for bad in [
            NativeType::new("json"),
            NativeType::new("jsonb"),
            NativeType::new("xml"),
            NativeType::new("inet"),
            NativeType::new("interval"),
            NativeType::new("timetz"),
            NativeType::new("int4[]"),
            NativeType::new("_int4"),
            NativeType::new("unknown_pg_type"),
        ] {
            let err = m.to_logical(&bad).expect_err("must reject unsupported");
            assert!(
                matches!(err, TypeError::Unsupported { .. }),
                "expected Unsupported for {bad:?}, got {err:?}"
            );
        }

        assert!(matches!(
            m.to_logical(&NativeType::new("numeric").with_precision_scale(39, 2)),
            Err(TypeError::InvalidDecimal { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("numeric").with_scale(2)),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("varchar(0)")),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("timestamp(7)")),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("int4(8)")),
            Err(TypeError::InvalidNativeType { .. })
        ));
        assert!(matches!(
            m.to_logical(&NativeType::new("")),
            Err(TypeError::InvalidNativeType { .. })
        ));

        // Additional parser syntax error cases.
        for bad_syntax in [
            "numeric(10",
            "timestamp(6) (with time zone)",
            "numeric(10, 2))",
            "varchar()",
            "numeric(abc)",
            "int4)",
            "numeric(10, 2, 1)",
            "varchar(10, 20)",
            "timestamp(3, 6)",
            "timestamp(200)",
            "time(-1)",
        ] {
            assert!(
                matches!(
                    m.to_logical(&NativeType::new(bad_syntax)),
                    Err(TypeError::InvalidNativeType { .. })
                ),
                "expected InvalidNativeType for `{bad_syntax}`"
            );
        }

        // Numeric inline precision/scale range overflow cases.
        for bad_dec in [
            "numeric(-1)",
            "numeric(300)",
            "numeric(-5, 2)",
            "numeric(300, 2)",
            "numeric(10, 200)",
        ] {
            assert!(
                matches!(
                    m.to_logical(&NativeType::new(bad_dec)),
                    Err(TypeError::InvalidDecimal { .. })
                ),
                "expected InvalidDecimal for `{bad_dec}`"
            );
        }

        // NativeType with precision set and scale omitted defaults scale to 0.
        let mut prec_only = NativeType::new("numeric");
        prec_only.precision = Some(14);
        assert_eq!(
            m.to_logical(&prec_only).expect("precision-only numeric"),
            LogicalType::Decimal {
                precision: 14,
                scale: 0
            }
        );

        // `name` system identifier type maps to Utf8.
        assert_eq!(
            m.to_logical(&NativeType::new("name")).expect("name"),
            LogicalType::Utf8
        );
    }
}
