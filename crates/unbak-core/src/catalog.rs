//! Catalog metadata types discovered by sources and source capability flags.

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
        let mut fields: Vec<Field> = Vec::with_capacity(projection.len());
        for col_name in projection.columns() {
            let col = self
                .columns
                .iter()
                .find(|c| c.name == *col_name)
                .ok_or_else(|| Error::UnknownColumn {
                    table: self.id.to_string(),
                    column: col_name.clone(),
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
}
