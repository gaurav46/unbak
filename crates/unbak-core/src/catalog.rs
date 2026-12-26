//! Catalog metadata types discovered by sources and source capability flags.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use arrow_schema::{Field, Schema, SchemaRef};
use unbak_types::{LogicalType, NativeType};

use crate::error::{Error, Result};
use crate::plan::Projection;

/// Schema-qualified table identifier.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TableId {
    /// Database schema or namespace name (for example `"dbo"`).
    pub schema: String,
    /// Table name within `schema`.
    pub name: String,
}

impl TableId {
    /// Construct a new [`TableId`].
    pub fn new(schema: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            schema: schema.into(),
            name: name.into(),
        }
    }
}

impl fmt::Display for TableId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}", self.schema, self.name)
    }
}

/// Column metadata within a [`TableMeta`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColumnMeta {
    /// Column name as declared in the source catalog.
    pub name: String,
    /// Zero-based ordinal position in the source table.
    pub ordinal: u32,
    /// Source-native type descriptor.
    pub native_type: NativeType,
    /// Canonical logical type mapped from `native_type`.
    pub logical_type: LogicalType,
    /// Whether the column allows `NULL`.
    pub nullable: bool,
    /// Whether this column participates in the table's primary key.
    pub is_primary_key: bool,
}

/// Foreign-key relationship between two tables in a [`Catalog`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignKeyMeta {
    /// Constraint name in the source catalog.
    pub name: String,
    /// Referencing column names on the owning table, in key order.
    pub columns: Vec<String>,
    /// Target referenced table.
    pub referenced_table: TableId,
    /// Referenced column names on `referenced_table`, in key order.
    pub referenced_columns: Vec<String>,
}

/// Discovered table metadata, including columns, keys, and optional size estimates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableMeta {
    /// Schema-qualified table identifier.
    pub id: TableId,
    /// Columns in source ordinal order.
    pub columns: Vec<ColumnMeta>,
    /// Primary key column names in key order (empty if the table has no primary key).
    pub primary_key: Vec<String>,
    /// Foreign-key constraints originating from this table.
    pub foreign_keys: Vec<ForeignKeyMeta>,
    /// Optional estimated row count from catalog/allocation metadata.
    pub estimated_rows: Option<u64>,
    /// Optional estimated uncompressed data size in bytes.
    pub estimated_bytes: Option<u64>,
}

impl TableMeta {
    /// Build the full Arrow [`SchemaRef`] for all columns in this table.
    ///
    /// # Errors
    /// Returns [`Error::Type`] if any column's [`LogicalType`] fails validation.
    pub fn to_arrow_schema(&self) -> Result<SchemaRef> {
        let mut fields = Vec::with_capacity(self.columns.len());
        for col in &self.columns {
            fields.push(col.logical_type.to_arrow_field(&col.name, col.nullable)?);
        }
        Ok(Arc::new(Schema::new(fields)))
    }

    /// Build the projected Arrow [`SchemaRef`] matching `projection`'s exact column list and order.
    ///
    /// # Errors
    /// Returns [`Error::UnknownColumn`] if a requested column does not exist in `self`, or
    /// [`Error::Type`] if a logical type fails Arrow conversion.
    pub fn projected_arrow_schema(&self, projection: &Projection) -> Result<SchemaRef> {
        let cols = projection.columns();
        if let Some(indices) = projection.indices()
            && indices.len() == cols.len()
            && cols
                .iter()
                .zip(indices)
                .all(|(col_name, &idx)| self.columns.get(idx).is_some_and(|c| c.name == *col_name))
        {
            let mut fields: Vec<Field> = Vec::with_capacity(cols.len());
            for &idx in indices {
                if let Some(col) = self.columns.get(idx) {
                    fields.push(col.logical_type.to_arrow_field(&col.name, col.nullable)?);
                }
            }
            return Ok(Arc::new(Schema::new(fields)));
        }

        let mut col_by_name: HashMap<&str, &ColumnMeta> =
            HashMap::with_capacity(self.columns.len());
        for col in &self.columns {
            col_by_name.entry(col.name.as_str()).or_insert(col);
        }

        let mut fields: Vec<Field> = Vec::with_capacity(cols.len());
        for col_name in cols {
            let col = col_by_name.get(col_name.as_str()).copied().ok_or_else(|| {
                Error::UnknownColumn {
                    table: self.id.to_string(),
                    column: col_name.clone(),
                }
            })?;
            fields.push(col.logical_type.to_arrow_field(&col.name, col.nullable)?);
        }
        Ok(Arc::new(Schema::new(fields)))
    }
}

/// Complete schema catalog discovered from a source snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Catalog {
    /// Source connector kind (for example `"mssql-bak"`).
    pub source_kind: String,
    /// Optional database name reported by the source header or connection.
    pub database_name: Option<String>,
    /// Optional snapshot or backup-set identifier (for example LSN or backup GUID).
    pub snapshot_id: Option<String>,
    /// Discovered tables.
    pub tables: Vec<TableMeta>,
}

impl Catalog {
    /// Look up a table by its [`TableId`].
    pub fn table(&self, id: &TableId) -> Option<&TableMeta> {
        self.tables.iter().find(|t| &t.id == id)
    }
}

/// Capabilities declared by a [`crate::Source`] implementation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SourceCaps {
    /// Whether the source pushes down projections at the I/O / decode layer (required by ADR 0006).
    pub projection_pushdown: bool,
    /// Whether the source pushes down row predicates natively (for example live SQL sources).
    pub predicate_pushdown: bool,
    /// Whether the source splits reads into independent parallel partitions (ADR 0010).
    pub partitionable: bool,
    /// Whether the source supports selective extent/index reads for small table subsets.
    pub selective_read: bool,
    /// Whether the source can read columnstore segments.
    pub columnstore: bool,
    /// Whether the source supports incremental or CDC change streams.
    pub incremental: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_table() -> TableMeta {
        TableMeta {
            id: TableId::new("dbo", "patients"),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "patient_uuid".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("uniqueidentifier"),
                    logical_type: LogicalType::Uuid,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(100),
            estimated_bytes: Some(4096),
        }
    }

    #[test]
    fn table_meta_builds_full_and_projected_arrow_schemas_and_rejects_unknown_column() {
        let table = sample_table();
        let full = table.to_arrow_schema().expect("full schema");
        assert_eq!(full.fields().len(), 2);
        assert_eq!(full.field(0).name(), "patient_id");
        assert_eq!(full.field(1).name(), "patient_uuid");

        let proj = Projection::new(vec!["patient_uuid".to_owned()]).expect("proj");
        let projected = table
            .projected_arrow_schema(&proj)
            .expect("projected schema");
        assert_eq!(projected.fields().len(), 1);
        assert_eq!(projected.field(0).name(), "patient_uuid");

        let bad_proj = Projection::new(vec!["missing_col".to_owned()]).expect("bad proj");
        let err = table
            .projected_arrow_schema(&bad_proj)
            .expect_err("unknown column must fail");
        assert!(matches!(
            err,
            Error::UnknownColumn { ref column, .. } if column == "missing_col"
        ));

        let catalog = Catalog {
            source_kind: "mssql-bak".to_owned(),
            database_name: Some("SynthDb".to_owned()),
            snapshot_id: Some("snap-1".to_owned()),
            tables: vec![table],
        };
        assert!(catalog.table(&TableId::new("dbo", "patients")).is_some());
        assert!(catalog.table(&TableId::new("dbo", "other")).is_none());
    }

    #[test]
    fn projected_arrow_schema_preserves_exact_ordering_for_unresolved_and_resolved() {
        let table = sample_table();
        let unresolved = Projection::new(vec!["patient_uuid".to_owned(), "patient_id".to_owned()])
            .expect("unresolved proj");
        let resolved = unresolved.resolve(&table).expect("resolved proj");

        let schema_unresolved = table
            .projected_arrow_schema(&unresolved)
            .expect("schema from unresolved");
        let schema_resolved = table
            .projected_arrow_schema(&resolved)
            .expect("schema from resolved");

        assert_eq!(schema_unresolved, schema_resolved);
        assert_eq!(schema_resolved.fields().len(), 2);
        assert_eq!(schema_resolved.field(0).name(), "patient_uuid");
        assert_eq!(schema_resolved.field(1).name(), "patient_id");
    }

    #[test]
    fn projected_arrow_schema_preserves_first_match_for_duplicate_table_columns() {
        let table = TableMeta {
            id: TableId::new("dbo", "dups"),
            columns: vec![
                ColumnMeta {
                    name: "dup_col".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int"),
                    logical_type: LogicalType::Int32,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "dup_col".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("nvarchar(64)"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["dup_col".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let unresolved = Projection::new(vec!["dup_col".to_owned()]).expect("proj");
        let schema = table
            .projected_arrow_schema(&unresolved)
            .expect("first-match schema");
        assert_eq!(schema.fields().len(), 1);
        assert_eq!(schema.field(0).data_type(), &arrow_schema::DataType::Int32);
        assert!(!schema.field(0).is_nullable());
    }

    #[test]
    fn projected_arrow_schema_falls_back_safely_on_stale_or_out_of_bounds_indices() {
        let table = sample_table();

        // Swapped (name-mismatched) indices: points patient_uuid -> 0 (patient_id) and patient_id -> 1 (patient_uuid).
        let swapped = Projection::with_indices(
            vec!["patient_uuid".to_owned(), "patient_id".to_owned()],
            vec![0, 1],
        )
        .expect("swapped proj");
        let swapped_schema = table
            .projected_arrow_schema(&swapped)
            .expect("swapped indices must fall back to name lookup");
        assert_eq!(swapped_schema.field(0).name(), "patient_uuid");
        assert_eq!(swapped_schema.field(1).name(), "patient_id");

        // Out-of-bounds indices must fall back without panicking and produce the right schema.
        let oob = Projection::with_indices(
            vec!["patient_uuid".to_owned(), "patient_id".to_owned()],
            vec![99, 100],
        )
        .expect("oob proj");
        let oob_schema = table
            .projected_arrow_schema(&oob)
            .expect("out-of-bounds indices must fall back");
        assert_eq!(oob_schema, swapped_schema);

        // Stale indices referencing a missing column must fall back and return Error::UnknownColumn.
        let stale_missing = Projection::with_indices(
            vec![
                "patient_id".to_owned(),
                "missing_first".to_owned(),
                "missing_second".to_owned(),
            ],
            vec![0, 1, 42],
        )
        .expect("stale missing proj");
        let err = table
            .projected_arrow_schema(&stale_missing)
            .expect_err("missing column must fail");
        assert!(matches!(
            err,
            Error::UnknownColumn {
                ref table,
                ref column,
            } if table == "dbo.patients" && column == "missing_first"
        ));
    }

    #[test]
    fn projected_arrow_schema_reports_first_missing_column_in_projection_order() {
        let table = sample_table();
        let proj = Projection::new(vec![
            "patient_id".to_owned(),
            "missing_a".to_owned(),
            "missing_b".to_owned(),
        ])
        .expect("proj");
        let err = table
            .projected_arrow_schema(&proj)
            .expect_err("must report first missing column");
        assert!(matches!(
            err,
            Error::UnknownColumn {
                ref table,
                ref column,
            } if table == "dbo.patients" && column == "missing_a"
        ));
    }

    #[test]
    fn projected_arrow_schema_propagates_type_error_on_fast_and_fallback_paths() {
        let table = TableMeta {
            id: TableId::new("dbo", "bad_types"),
            columns: vec![
                ColumnMeta {
                    name: "ok_col".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("bigint"),
                    logical_type: LogicalType::Int64,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "bad_col".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("binary(0)"),
                    logical_type: LogicalType::FixedSizeBinary(0),
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["ok_col".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let unresolved = Projection::new(vec!["ok_col".to_owned(), "bad_col".to_owned()])
            .expect("unresolved proj");
        let resolved = unresolved.resolve(&table).expect("resolved proj");
        let stale =
            Projection::with_indices(vec!["ok_col".to_owned(), "bad_col".to_owned()], vec![1, 0])
                .expect("stale proj");

        for proj in [&unresolved, &resolved, &stale] {
            let err = table
                .projected_arrow_schema(proj)
                .expect_err("invalid logical type must propagate Error::Type");
            assert!(matches!(
                err,
                Error::Type(unbak_types::TypeError::InvalidFixedSizeBinary { length: 0 })
            ));
        }
    }
}
