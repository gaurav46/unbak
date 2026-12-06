//! Apache Iceberg v2 [`TypeMapper`] implementation, deterministic field ID assignment, and strict
//! identifier validation.

use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::sync::Arc;

use arrow_schema::{Field, Schema, SchemaRef};
use parquet::arrow::PARQUET_FIELD_ID_META_KEY;
use serde::{Deserialize, Serialize};
use unbak_core::{Error, Result, TargetSchema, WriteMode};
use unbak_types::{LogicalType, TypeError, TypeMapper};

/// Maximum permitted byte length for an Iceberg namespace, table, or column identifier.
pub const MAX_IDENT_LEN: usize = 255;

/// Canonical Apache Iceberg v2 primitive data types.
///
/// Covers all 14 Iceberg v2 primitive types (`boolean`, `int`, `long`, `float`, `double`,
/// `decimal(P,S)`, `string`, `binary`, `fixed[N]`, `date`, `time`, `timestamp`, `timestamptz`,
/// `uuid`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum IcebergPrimitiveType {
    /// Iceberg `boolean` (true/false).
    Boolean,
    /// Iceberg `int` (32-bit signed integer).
    Int,
    /// Iceberg `long` (64-bit signed integer).
    Long,
    /// Iceberg `float` (32-bit IEEE 754 floating-point).
    Float,
    /// Iceberg `double` (64-bit IEEE 754 floating-point).
    Double,
    /// Iceberg `decimal(P,S)` with `1 <= precision <= 38` and `0 <= scale <= precision`.
    Decimal {
        /// Total decimal digits (`1..=38`).
        precision: u8,
        /// Fractional digits (`0..=precision`).
        scale: i8,
    },
    /// Iceberg `string` (arbitrary-length UTF-8 character sequence).
    String,
    /// Iceberg `binary` (arbitrary-length byte array).
    Binary,
    /// Iceberg `fixed[N]` (fixed-length byte array of positive length `N`).
    Fixed(i32),
    /// Iceberg `date` (calendar date without timezone or time).
    Date,
    /// Iceberg `time` (time of day without date or timezone).
    Time,
    /// Iceberg `timestamp` (timestamp without timezone).
    Timestamp,
    /// Iceberg `timestamptz` (timestamp with UTC timezone adjustment).
    Timestamptz,
    /// Iceberg `uuid` (universally unique 16-byte identifier).
    Uuid,
}

impl IcebergPrimitiveType {
    /// Render the canonical Apache Iceberg v2 JSON primitive type string.
    #[must_use]
    pub fn as_iceberg_type(&self) -> String {
        match *self {
            Self::Boolean => "boolean".to_owned(),
            Self::Int => "int".to_owned(),
            Self::Long => "long".to_owned(),
            Self::Float => "float".to_owned(),
            Self::Double => "double".to_owned(),
            Self::Decimal { precision, scale } => format!("decimal({precision},{scale})"),
            Self::String => "string".to_owned(),
            Self::Binary => "binary".to_owned(),
            Self::Fixed(len) => format!("fixed[{len}]"),
            Self::Date => "date".to_owned(),
            Self::Time => "time".to_owned(),
            Self::Timestamp => "timestamp".to_owned(),
            Self::Timestamptz => "timestamptz".to_owned(),
            Self::Uuid => "uuid".to_owned(),
        }
    }
}

impl fmt::Display for IcebergPrimitiveType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.as_iceberg_type())
    }
}

/// Single column entry inside an Apache Iceberg v2 struct schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IcebergField {
    /// Deterministic 1-based Iceberg column field ID (`1..=N`).
    pub id: i32,
    /// Column name.
    pub name: String,
    /// Whether the column forbids `NULL` (`!nullable`).
    pub required: bool,
    /// Apache Iceberg v2 primitive type expression (for example `"long"`, `"decimal(18,4)"`,
    /// `"fixed[16]"`, `"uuid"`).
    #[serde(rename = "type")]
    pub field_type: String,
}

/// Apache Iceberg v2 table schema (`"type": "struct"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IcebergSchema {
    /// Always `"struct"` per Apache Iceberg v2 specification.
    #[serde(rename = "type")]
    pub schema_type: String,
    /// Monotonic schema version identifier (`0` for the initial table schema).
    #[serde(rename = "schema-id")]
    pub schema_id: i32,
    /// Deterministic field IDs of required primary-key / identifier columns.
    #[serde(
        rename = "identifier-field-ids",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub identifier_field_ids: Vec<i32>,
    /// Ordered struct fields with deterministic IDs `1..=N`.
    pub fields: Vec<IcebergField>,
}

impl IcebergSchema {
    /// Return the highest Iceberg column field ID assigned in this schema (`0` if empty).
    #[must_use]
    pub fn last_column_id(&self) -> i32 {
        self.fields.iter().map(|f| f.id).max().unwrap_or(0)
    }

    /// Look up a field's deterministic Iceberg field ID by column name.
    #[must_use]
    pub fn field_id_by_name(&self, name: &str) -> Option<i32> {
        self.fields.iter().find(|f| f.name == name).map(|f| f.id)
    }
}

/// Maps canonical [`LogicalType`] values into Apache Iceberg v2 primitive types and builds
/// deterministic Iceberg v2 table schemas.
///
/// Every Iceberg column generated by unbak flows through this mapper so source-specific types are
/// never special-cased inside sink code.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct IcebergTypeMapper;

impl IcebergTypeMapper {
    /// Map a canonical [`LogicalType`] to its [`IcebergPrimitiveType`].
    ///
    /// # Errors
    /// Returns [`TypeError`] if `logical` fails validation (for example out-of-range decimal
    /// precision/scale or non-positive `FixedSizeBinary` length).
    pub fn to_iceberg_primitive(
        &self,
        logical: &LogicalType,
    ) -> std::result::Result<IcebergPrimitiveType, TypeError> {
        logical.validate()?;
        Ok(match *logical {
            LogicalType::Boolean => IcebergPrimitiveType::Boolean,
            LogicalType::Int8 | LogicalType::Int16 | LogicalType::Int32 | LogicalType::UInt8 => {
                IcebergPrimitiveType::Int
            }
            LogicalType::Int64 => IcebergPrimitiveType::Long,
            LogicalType::Float32 => IcebergPrimitiveType::Float,
            LogicalType::Float64 => IcebergPrimitiveType::Double,
            LogicalType::Decimal { precision, scale } => {
                IcebergPrimitiveType::Decimal { precision, scale }
            }
            LogicalType::Utf8 | LogicalType::LargeUtf8 => IcebergPrimitiveType::String,
            LogicalType::Binary | LogicalType::LargeBinary => IcebergPrimitiveType::Binary,
            LogicalType::FixedSizeBinary(len) => IcebergPrimitiveType::Fixed(len),
            LogicalType::Date32 => IcebergPrimitiveType::Date,
            LogicalType::Time64Nanosecond => IcebergPrimitiveType::Time,
            LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond => {
                IcebergPrimitiveType::Timestamp
            }
            LogicalType::Uuid => IcebergPrimitiveType::Uuid,
        })
    }

    /// Build a deterministic Apache Iceberg v2 [`IcebergSchema`] from a [`TargetSchema`] and
    /// [`WriteMode`], assigning deterministic column field IDs `1..=N` in column order.
    ///
    /// - [`WriteMode::Raw`]: preserves exact Arrow field nullability (`required = !nullable`).
    /// - [`WriteMode::Lake`]: preserves nullability for primary-key columns and marks non-PK
    ///   columns optional (`required = false`) for analytics evolution friendliness.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if the schema has zero columns, invalid/duplicate column
    /// names, or unknown/duplicate primary-key columns; or [`Error::Type`] if any Arrow field
    /// cannot be mapped to a canonical [`LogicalType`].
    pub fn build_iceberg_schema(
        &self,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> Result<IcebergSchema> {
        let arrow_fields = schema.arrow_schema.fields();
        if arrow_fields.is_empty() {
            return Err(Error::data(
                "IcebergTypeMapper::build_iceberg_schema",
                "target schema must contain at least one column",
            ));
        }

        let mut seen_cols: BTreeSet<&str> = BTreeSet::new();
        for field in arrow_fields {
            validate_ident(field.name(), "column")?;
            if !seen_cols.insert(field.name().as_str()) {
                return Err(Error::data(
                    "IcebergTypeMapper::build_iceberg_schema",
                    format!("duplicate column `{}` in target schema", field.name()),
                ));
            }
        }

        let mut pk_set: BTreeSet<&str> = BTreeSet::new();
        for pk_col in &schema.primary_key {
            validate_ident(pk_col, "primary_key")?;
            if !seen_cols.contains(pk_col.as_str()) {
                return Err(Error::data(
                    "IcebergTypeMapper::build_iceberg_schema",
                    format!("primary key column `{pk_col}` does not exist in target schema"),
                ));
            }
            if !pk_set.insert(pk_col.as_str()) {
                return Err(Error::data(
                    "IcebergTypeMapper::build_iceberg_schema",
                    format!("duplicate primary key column `{pk_col}`"),
                ));
            }
        }

        let mut fields = Vec::with_capacity(arrow_fields.len());
        let mut field_id_by_name: HashMap<&str, (i32, bool)> =
            HashMap::with_capacity(arrow_fields.len());

        for (idx, field) in arrow_fields.iter().enumerate() {
            let ordinal = idx.checked_add(1).ok_or_else(|| {
                Error::data(
                    "IcebergTypeMapper::build_iceberg_schema",
                    "column ordinal overflow",
                )
            })?;
            let id = i32::try_from(ordinal).map_err(|_| {
                Error::data(
                    "IcebergTypeMapper::build_iceberg_schema",
                    "column count exceeds Iceberg i32 field id range",
                )
            })?;

            let logical = LogicalType::from_arrow_field(field)?;
            let is_pk = pk_set.contains(field.name().as_str());
            let nullable = match mode {
                WriteMode::Raw => field.is_nullable(),
                WriteMode::Lake => {
                    if is_pk {
                        field.is_nullable()
                    } else {
                        true
                    }
                }
            };
            let required = !nullable;
            let field_type = self.to_sink_ddl(&logical, nullable)?;

            field_id_by_name.insert(field.name().as_str(), (id, required));
            fields.push(IcebergField {
                id,
                name: field.name().clone(),
                required,
                field_type,
            });
        }

        // Per Iceberg v2 spec, identifier-field-ids may only reference required primitive fields.
        let mut identifier_field_ids = Vec::new();
        for pk_col in &schema.primary_key {
            if let Some(&(id, required)) = field_id_by_name.get(pk_col.as_str())
                && required
            {
                identifier_field_ids.push(id);
            }
        }

        Ok(IcebergSchema {
            schema_type: "struct".to_owned(),
            schema_id: 0,
            identifier_field_ids,
            fields,
        })
    }

    /// Return a copy of `arrow_schema` where every [`Field`] preserves its existing metadata
    /// (such as `unbak.logical_type`) and additionally carries `PARQUET:field_id` matching the
    /// deterministic Iceberg field IDs (`1..=N`) in `iceberg_schema`.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `arrow_schema` and `iceberg_schema` differ in column
    /// count or column names.
    pub fn annotate_arrow_schema_with_field_ids(
        arrow_schema: &Schema,
        iceberg_schema: &IcebergSchema,
    ) -> Result<SchemaRef> {
        if arrow_schema.fields().len() != iceberg_schema.fields.len() {
            return Err(Error::data(
                "IcebergTypeMapper::annotate_arrow_schema_with_field_ids",
                format!(
                    "arrow schema column count ({}) does not match iceberg schema ({})",
                    arrow_schema.fields().len(),
                    iceberg_schema.fields.len()
                ),
            ));
        }

        let mut annotated_fields = Vec::with_capacity(arrow_schema.fields().len());
        for (arrow_field, iceberg_field) in arrow_schema
            .fields()
            .iter()
            .zip(iceberg_schema.fields.iter())
        {
            if arrow_field.name() != &iceberg_field.name {
                return Err(Error::data(
                    "IcebergTypeMapper::annotate_arrow_schema_with_field_ids",
                    format!(
                        "arrow field `{}` does not match iceberg field `{}`",
                        arrow_field.name(),
                        iceberg_field.name
                    ),
                ));
            }
            let mut metadata = arrow_field.metadata().clone();
            metadata.insert(
                PARQUET_FIELD_ID_META_KEY.to_owned(),
                iceberg_field.id.to_string(),
            );
            let field = Field::new(
                arrow_field.name().clone(),
                arrow_field.data_type().clone(),
                arrow_field.is_nullable(),
            )
            .with_metadata(metadata);
            annotated_fields.push(field);
        }

        Ok(Arc::new(Schema::new_with_metadata(
            annotated_fields,
            arrow_schema.metadata().clone(),
        )))
    }
}

impl TypeMapper for IcebergTypeMapper {
    fn kind(&self) -> &'static str {
        "iceberg"
    }

    fn to_sink_ddl(
        &self,
        logical: &LogicalType,
        _nullable: bool,
    ) -> std::result::Result<String, TypeError> {
        self.to_iceberg_primitive(logical)
            .map(|primitive| primitive.as_iceberg_type())
    }
}

/// Strictly validate an Iceberg / SQL identifier (`[A-Za-z_][A-Za-z0-9_]{0,254}`).
///
/// Restricting identifiers to ASCII letters, digits, and underscores prevents SQL injection,
/// path traversal, and catalog key ambiguities across namespaces, tables, columns, and catalog
/// names.
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `ident` is empty, exceeds [`MAX_IDENT_LEN`], or contains
/// disallowed characters.
pub fn validate_ident(ident: &str, role: &'static str) -> Result<()> {
    let bytes = ident.as_bytes();
    let Some(&first) = bytes.first() else {
        return Err(Error::data(
            "validate_ident",
            format!("{role} identifier must not be empty"),
        ));
    };
    if bytes.len() > MAX_IDENT_LEN {
        return Err(Error::data(
            "validate_ident",
            format!(
                "{role} identifier length {} exceeds maximum {MAX_IDENT_LEN}",
                bytes.len()
            ),
        ));
    }
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return Err(Error::data(
            "validate_ident",
            format!("{role} identifier must start with an ASCII letter or underscore"),
        ));
    }
    if !bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(Error::data(
            "validate_ident",
            format!("{role} identifier must contain only ASCII letters, digits, and underscores"),
        ));
    }
    Ok(())
}

/// Validate and normalize a run identifier for safe embedding in stage identifiers and snapshot
/// summaries (`[A-Za-z0-9_-]{1,128}`).
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `run_id` is empty, exceeds 128 bytes, or contains
/// characters outside `[A-Za-z0-9_-]`.
pub fn sanitize_run_id_segment(run_id: &str) -> Result<String> {
    if run_id.is_empty() {
        return Err(Error::data(
            "sanitize_run_id_segment",
            "run_id must not be empty",
        ));
    }
    if run_id.len() > 128 {
        return Err(Error::data(
            "sanitize_run_id_segment",
            format!("run_id length {} exceeds maximum 128", run_id.len()),
        ));
    }
    let mut out = String::with_capacity(run_id.len());
    for byte in run_id.bytes() {
        if byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' {
            out.push(char::from(byte));
        } else {
            return Err(Error::data(
                "sanitize_run_id_segment",
                "run_id must contain only ASCII alphanumerics, underscores, and hyphens",
            ));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use unbak_core::TableId;

    #[test]
    fn maps_all_19_logical_types_to_iceberg_v2_primitives() {
        let mapper = IcebergTypeMapper;
        assert_eq!(mapper.kind(), "iceberg");

        let cases: Vec<(LogicalType, &str)> = vec![
            (LogicalType::Boolean, "boolean"),
            (LogicalType::Int8, "int"),
            (LogicalType::Int16, "int"),
            (LogicalType::Int32, "int"),
            (LogicalType::Int64, "long"),
            (LogicalType::UInt8, "int"),
            (LogicalType::Float32, "float"),
            (LogicalType::Float64, "double"),
            (
                LogicalType::decimal(18, 4).expect("valid decimal"),
                "decimal(18,4)",
            ),
            (LogicalType::Utf8, "string"),
            (LogicalType::LargeUtf8, "string"),
            (LogicalType::Binary, "binary"),
            (LogicalType::LargeBinary, "binary"),
            (
                LogicalType::fixed_size_binary(16).expect("valid fixed"),
                "fixed[16]",
            ),
            (LogicalType::Date32, "date"),
            (LogicalType::Time64Nanosecond, "time"),
            (LogicalType::TimestampMicrosecond, "timestamp"),
            (LogicalType::TimestampNanosecond, "timestamp"),
            (LogicalType::Uuid, "uuid"),
        ];

        assert_eq!(cases.len(), 19);
        for (logical, expected) in cases {
            assert_eq!(
                mapper
                    .to_sink_ddl(&logical, false)
                    .expect("non-null mapping"),
                expected
            );
            assert_eq!(
                mapper
                    .to_sink_ddl(&logical, true)
                    .expect("nullable mapping"),
                expected
            );
        }

        assert_eq!(
            IcebergPrimitiveType::Timestamptz.as_iceberg_type(),
            "timestamptz"
        );
    }

    #[test]
    fn invalid_logical_types_are_rejected() {
        let mapper = IcebergTypeMapper;
        assert!(
            mapper
                .to_sink_ddl(
                    &LogicalType::Decimal {
                        precision: 0,
                        scale: 0
                    },
                    false
                )
                .is_err()
        );
        assert!(
            mapper
                .to_sink_ddl(
                    &LogicalType::Decimal {
                        precision: 39,
                        scale: 2
                    },
                    false
                )
                .is_err()
        );
        assert!(
            mapper
                .to_sink_ddl(&LogicalType::FixedSizeBinary(0), false)
                .is_err()
        );
        assert!(
            mapper
                .to_sink_ddl(&LogicalType::FixedSizeBinary(-4), true)
                .is_err()
        );
    }

    #[test]
    fn build_iceberg_schema_assigns_deterministic_1_based_field_ids() {
        let mapper = IcebergTypeMapper;
        let fields = vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Uuid
                .to_arrow_field("patient_uuid", false)
                .expect("uuid"),
            LogicalType::Utf8
                .to_arrow_field("name", true)
                .expect("name"),
            LogicalType::decimal(10, 2)
                .expect("dec")
                .to_arrow_field("amount", false)
                .expect("amount"),
        ];
        let target = TargetSchema {
            table: TableId::new("dbo", "patients"),
            arrow_schema: Arc::new(Schema::new(fields)),
            primary_key: vec!["id".to_owned()],
        };

        let raw = mapper
            .build_iceberg_schema(&target, WriteMode::Raw)
            .expect("raw schema");
        assert_eq!(raw.schema_type, "struct");
        assert_eq!(raw.schema_id, 0);
        assert_eq!(raw.identifier_field_ids, vec![1]);
        assert_eq!(raw.last_column_id(), 4);
        assert_eq!(
            raw.fields
                .iter()
                .map(|f| (f.id, f.name.as_str(), f.required, f.field_type.as_str()))
                .collect::<Vec<_>>(),
            vec![
                (1, "id", true, "long"),
                (2, "patient_uuid", true, "uuid"),
                (3, "name", false, "string"),
                (4, "amount", true, "decimal(10,2)"),
            ]
        );

        let lake = mapper
            .build_iceberg_schema(&target, WriteMode::Lake)
            .expect("lake schema");
        assert_eq!(lake.identifier_field_ids, vec![1]);
        assert!(lake.fields[0].required);
        assert!(!lake.fields[1].required);
        assert!(!lake.fields[2].required);
        assert!(!lake.fields[3].required);
    }

    #[test]
    fn validate_ident_rejects_sqli_and_path_traversal() {
        assert!(validate_ident("dbo", "namespace").is_ok());
        assert!(validate_ident("_table_1", "table").is_ok());
        assert!(validate_ident("", "table").is_err());
        assert!(validate_ident("1abc", "table").is_err());
        assert!(validate_ident("../etc", "table").is_err());
        assert!(validate_ident("dbo; DROP TABLE x", "table").is_err());
        assert!(validate_ident("a\"b", "table").is_err());
        assert!(validate_ident("a'b", "table").is_err());
        assert!(validate_ident(&"a".repeat(256), "table").is_err());
    }
}
