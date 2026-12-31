//! Apache Iceberg v2 [`TypeMapper`] implementation, deterministic field ID assignment, and strict
//! identifier validation.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use arrow_schema::{Field, Schema, SchemaRef};
use parquet::arrow::PARQUET_FIELD_ID_META_KEY;
use serde::{Deserialize, Serialize};
use unbak_core::{
    Error, Result, RunIdHyphenPolicy, TargetSchema, WriteMode, validate_target_schema,
};
use unbak_types::{LogicalType, TypeError, TypeMapper};

pub use unbak_core::{MAX_IDENT_LEN, validate_ident};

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
        Ok(match logical {
            LogicalType::Boolean => IcebergPrimitiveType::Boolean,
            LogicalType::Int8 | LogicalType::Int16 | LogicalType::Int32 | LogicalType::UInt8 => {
                IcebergPrimitiveType::Int
            }
            LogicalType::Int64 => IcebergPrimitiveType::Long,
            LogicalType::Float32 => IcebergPrimitiveType::Float,
            LogicalType::Float64 => IcebergPrimitiveType::Double,
            LogicalType::Decimal { precision, scale } => IcebergPrimitiveType::Decimal {
                precision: *precision,
                scale: *scale,
            },
            LogicalType::Utf8 | LogicalType::LargeUtf8 => IcebergPrimitiveType::String,
            LogicalType::Binary | LogicalType::LargeBinary => IcebergPrimitiveType::Binary,
            LogicalType::FixedSizeBinary(len) => IcebergPrimitiveType::Fixed(*len),
            LogicalType::Date32 => IcebergPrimitiveType::Date,
            LogicalType::Time64Nanosecond => IcebergPrimitiveType::Time,
            LogicalType::TimestampMicrosecond | LogicalType::TimestampNanosecond => {
                IcebergPrimitiveType::Timestamp
            }
            LogicalType::Uuid => IcebergPrimitiveType::Uuid,
            LogicalType::List(_) => {
                return Err(TypeError::UnsupportedSinkType {
                    sink_kind: self.kind(),
                    logical_type: logical.to_string(),
                    reason: "list type is not an Iceberg primitive type",
                });
            }
        })
    }

    /// Build a deterministic Apache Iceberg v2 [`IcebergSchema`] from a [`TargetSchema`] and
    /// [`WriteMode`], assigning deterministic column field IDs `1..=N` in column order.
    ///
    /// - [`WriteMode::Raw`]: preserves exact Arrow field nullability (`required = !nullable`).
    /// - [`WriteMode::Lake`], [`WriteMode::Incremental`], and [`WriteMode::FullRefreshAppend`]:
    ///   preserves nullability for primary-key columns and marks non-PK columns optional
    ///   (`required = false`) for analytics evolution friendliness.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if the schema has zero columns, invalid/duplicate column
    /// names, or duplicate primary-key columns; [`Error::UnknownColumn`] if a primary-key column
    /// does not exist in the schema; or [`Error::Type`] if any Arrow field cannot be mapped to a
    /// canonical [`LogicalType`].
    pub fn build_iceberg_schema(
        &self,
        schema: &TargetSchema,
        mode: WriteMode,
    ) -> Result<IcebergSchema> {
        let validated = validate_target_schema(schema, "IcebergTypeMapper::build_iceberg_schema")?;
        let arrow_fields = schema.arrow_schema.fields();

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
            let is_pk = validated.primary_key_names.contains(field.name().as_str());
            let nullable = match mode {
                WriteMode::Raw => field.is_nullable(),
                WriteMode::Lake | WriteMode::Incremental | WriteMode::FullRefreshAppend => {
                    if is_pk { field.is_nullable() } else { true }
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
        if let LogicalType::List(elem) = logical {
            if matches!(elem.as_ref(), LogicalType::List(_)) {
                return Err(TypeError::UnsupportedSinkType {
                    sink_kind: self.kind(),
                    logical_type: logical.to_string(),
                    reason: "nested list types are not supported; only 1D lists are supported",
                });
            }
            let elem_type = self.to_iceberg_primitive(elem)?.as_iceberg_type();
            return Ok(format!("list<{elem_type}>"));
        }
        self.to_iceberg_primitive(logical)
            .map(|primitive| primitive.as_iceberg_type())
    }
}

/// Validate and normalize a run identifier for safe embedding in stage identifiers and snapshot
/// summaries (`[A-Za-z0-9_-]{1,128}`).
///
/// # Errors
/// Returns [`Error::InvalidInput`] if `run_id` is empty, exceeds 128 bytes, or contains
/// characters outside `[A-Za-z0-9_-]`.
pub fn sanitize_run_id_segment(run_id: &str) -> Result<String> {
    unbak_core::sanitize_run_id_segment(run_id, RunIdHyphenPolicy::Preserve)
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
            destination_naming: None,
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

    #[test]
    fn primitive_display_and_schema_helpers_cover_all_variants() {
        let primitives = [
            (IcebergPrimitiveType::Boolean, "boolean"),
            (IcebergPrimitiveType::Int, "int"),
            (IcebergPrimitiveType::Long, "long"),
            (IcebergPrimitiveType::Float, "float"),
            (IcebergPrimitiveType::Double, "double"),
            (
                IcebergPrimitiveType::Decimal {
                    precision: 12,
                    scale: 3,
                },
                "decimal(12,3)",
            ),
            (IcebergPrimitiveType::String, "string"),
            (IcebergPrimitiveType::Binary, "binary"),
            (IcebergPrimitiveType::Fixed(8), "fixed[8]"),
            (IcebergPrimitiveType::Date, "date"),
            (IcebergPrimitiveType::Time, "time"),
            (IcebergPrimitiveType::Timestamp, "timestamp"),
            (IcebergPrimitiveType::Timestamptz, "timestamptz"),
            (IcebergPrimitiveType::Uuid, "uuid"),
        ];
        for (prim, expected) in primitives {
            assert_eq!(prim.to_string(), expected);
        }

        let schema = IcebergSchema {
            schema_type: "struct".to_owned(),
            schema_id: 0,
            identifier_field_ids: vec![],
            fields: vec![
                IcebergField {
                    id: 1,
                    name: "id".to_owned(),
                    required: true,
                    field_type: "long".to_owned(),
                },
                IcebergField {
                    id: 2,
                    name: "label".to_owned(),
                    required: false,
                    field_type: "string".to_owned(),
                },
            ],
        };
        assert_eq!(schema.field_id_by_name("id"), Some(1));
        assert_eq!(schema.field_id_by_name("label"), Some(2));
        assert_eq!(schema.field_id_by_name("missing"), None);
        assert_eq!(schema.last_column_id(), 2);

        let empty_schema = IcebergSchema {
            schema_type: "struct".to_owned(),
            schema_id: 0,
            identifier_field_ids: vec![],
            fields: vec![],
        };
        assert_eq!(empty_schema.last_column_id(), 0);
    }

    #[test]
    fn build_schema_annotate_and_run_id_validation_reject_invalid_inputs() {
        let mapper = IcebergTypeMapper;

        // Empty schema rejected.
        let empty = TargetSchema {
            table: TableId::new("dbo", "empty"),
            arrow_schema: Arc::new(Schema::empty()),
            primary_key: vec![],
            destination_naming: None,
        };
        assert!(mapper.build_iceberg_schema(&empty, WriteMode::Raw).is_err());

        // Duplicate column names rejected.
        let dup_col = TargetSchema {
            table: TableId::new("dbo", "dup"),
            arrow_schema: Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", false).expect("id"),
                LogicalType::Int64.to_arrow_field("id", true).expect("id2"),
            ])),
            primary_key: vec![],
            destination_naming: None,
        };
        assert!(
            mapper
                .build_iceberg_schema(&dup_col, WriteMode::Raw)
                .is_err()
        );

        // Unknown primary key column returns Error::UnknownColumn.
        let unknown_pk = TargetSchema {
            table: TableId::new("dbo", "t"),
            arrow_schema: Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            ])),
            primary_key: vec!["missing_pk".to_owned()],
            destination_naming: None,
        };
        assert!(matches!(
            mapper.build_iceberg_schema(&unknown_pk, WriteMode::Raw),
            Err(Error::UnknownColumn {
                ref table,
                ref column,
            }) if table == "dbo.t" && column == "missing_pk"
        ));

        // Duplicate primary key column rejected.
        let dup_pk = TargetSchema {
            table: TableId::new("dbo", "t"),
            arrow_schema: Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            ])),
            primary_key: vec!["id".to_owned(), "id".to_owned()],
            destination_naming: None,
        };
        assert!(
            mapper
                .build_iceberg_schema(&dup_pk, WriteMode::Raw)
                .is_err()
        );

        // Nullable primary key is permitted on the schema, but omitted from identifier-field-ids.
        let nullable_pk = TargetSchema {
            table: TableId::new("dbo", "t"),
            arrow_schema: Arc::new(Schema::new(vec![
                LogicalType::Int64.to_arrow_field("id", true).expect("id"),
            ])),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };
        let built = mapper
            .build_iceberg_schema(&nullable_pk, WriteMode::Lake)
            .expect("nullable pk schema");
        assert_eq!(built.identifier_field_ids, Vec::<i32>::new());
        assert!(!built.fields[0].required);

        // annotate_arrow_schema_with_field_ids rejects count and name mismatches.
        let two_col_arrow = Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", true).expect("id"),
            LogicalType::Utf8
                .to_arrow_field("extra", true)
                .expect("extra"),
        ]);
        assert!(
            IcebergTypeMapper::annotate_arrow_schema_with_field_ids(&two_col_arrow, &built)
                .is_err()
        );

        let wrong_name_arrow = Schema::new(vec![
            LogicalType::Int64
                .to_arrow_field("other", true)
                .expect("other"),
        ]);
        assert!(
            IcebergTypeMapper::annotate_arrow_schema_with_field_ids(&wrong_name_arrow, &built)
                .is_err()
        );

        // sanitize_run_id_segment edge cases.
        assert!(sanitize_run_id_segment("").is_err());
        assert!(sanitize_run_id_segment(&"r".repeat(129)).is_err());
        assert!(sanitize_run_id_segment("bad/run").is_err());
        assert_eq!(
            sanitize_run_id_segment("run_2026-01").expect("valid run"),
            "run_2026-01"
        );
    }

    #[test]
    fn destination_metadata_columns_map_with_deterministic_field_ids() {
        let mapper = IcebergTypeMapper;
        let base = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).expect("id"),
            LogicalType::Utf8
                .to_arrow_field("status", true)
                .expect("status"),
        ]));
        let with_meta =
            unbak_core::append_destination_metadata_fields(&base).expect("append metadata fields");
        let schema = TargetSchema {
            table: TableId::new("public", "orders"),
            arrow_schema: Arc::clone(&with_meta),
            primary_key: vec!["id".to_owned()],
            destination_naming: None,
        };

        let raw_iceberg = mapper
            .build_iceberg_schema(&schema, WriteMode::Raw)
            .expect("raw iceberg schema");
        assert_eq!(raw_iceberg.fields.len(), 4);
        assert_eq!(raw_iceberg.fields[2].id, 3);
        assert_eq!(raw_iceberg.fields[2].name, "_unbak_run_id");
        assert_eq!(raw_iceberg.fields[2].field_type, "string");
        assert!(raw_iceberg.fields[2].required);
        assert_eq!(raw_iceberg.fields[3].id, 4);
        assert_eq!(raw_iceberg.fields[3].name, "_unbak_extracted_at");
        assert_eq!(raw_iceberg.fields[3].field_type, "timestamp");
        assert!(raw_iceberg.fields[3].required);

        let annotated =
            IcebergTypeMapper::annotate_arrow_schema_with_field_ids(&with_meta, &raw_iceberg)
                .expect("annotate field ids");
        assert_eq!(
            annotated
                .field(2)
                .metadata()
                .get(PARQUET_FIELD_ID_META_KEY)
                .map(String::as_str),
            Some("3")
        );
        assert_eq!(
            annotated
                .field(3)
                .metadata()
                .get(PARQUET_FIELD_ID_META_KEY)
                .map(String::as_str),
            Some("4")
        );

        for mode in [
            WriteMode::Lake,
            WriteMode::Incremental,
            WriteMode::FullRefreshAppend,
        ] {
            let iceberg = mapper
                .build_iceberg_schema(&schema, mode)
                .expect("lake/incremental iceberg schema");
            assert_eq!(iceberg.fields[2].id, 3);
            assert_eq!(iceberg.fields[2].name, "_unbak_run_id");
            assert_eq!(iceberg.fields[2].field_type, "string");
            assert!(
                !iceberg.fields[2].required,
                "mode {mode:?} should keep _unbak_run_id optional"
            );
            assert_eq!(iceberg.fields[3].id, 4);
            assert_eq!(iceberg.fields[3].name, "_unbak_extracted_at");
            assert_eq!(iceberg.fields[3].field_type, "timestamp");
            assert!(
                !iceberg.fields[3].required,
                "mode {mode:?} should keep _unbak_extracted_at optional"
            );
        }
    }

    #[test]
    fn maps_list_logical_types_to_iceberg_list_ddl() {
        let mapper = IcebergTypeMapper;
        let text_list = LogicalType::list(LogicalType::Utf8).expect("list utf8");
        let int_list = LogicalType::list(LogicalType::Int32).expect("list int32");
        let uuid_list = LogicalType::list(LogicalType::Uuid).expect("list uuid");

        assert_eq!(
            mapper.to_sink_ddl(&text_list, true).expect("list string"),
            "list<string>"
        );
        assert_eq!(
            mapper.to_sink_ddl(&int_list, false).expect("list int"),
            "list<int>"
        );
        assert_eq!(
            mapper.to_sink_ddl(&uuid_list, true).expect("list uuid"),
            "list<uuid>"
        );

        let nested = LogicalType::List(Box::new(text_list));
        assert!(matches!(
            mapper.to_sink_ddl(&nested, true),
            Err(TypeError::UnsupportedSinkType { .. })
        ));
    }
}
