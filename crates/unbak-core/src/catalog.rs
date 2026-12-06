//! Catalog metadata a source discovers: tables, columns, keys.
//!
//! Catalog entries are schema metadata (names, types, counts), never data values.

use std::sync::Arc;

use arrow::datatypes::{Schema, SchemaRef};
use unbak_types::{LogicalType, NativeType};

use crate::error::{Error, Result};
use crate::ids::TableRef;
use crate::plan::Projection;

/// One column of a discovered table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColumnMeta {
    /// Column name.
    pub name: String,
    /// 1-based position in the table.
    pub ordinal: u32,
    /// The type as the source declares it.
    pub native_type: NativeType,
    /// The logical type, or `None` if the source's [`unbak_types::TypeMapper`] does not support
    /// the native type. Such a column can be listed but never selected.
    pub logical_type: Option<LogicalType>,
    /// Whether the column allows NULL.
    pub nullable: bool,
}

/// A foreign key from a table to a referenced table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignKey {
    /// Constraint name.
    pub name: String,
    /// Referencing columns, in key order.
    pub columns: Vec<String>,
    /// The referenced table.
    pub referenced_table: TableRef,
    /// Referenced columns, in key order.
    pub referenced_columns: Vec<String>,
}

/// One discovered table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableMeta {
    /// The table.
    pub table: TableRef,
    /// Columns in ordinal order.
    pub columns: Vec<ColumnMeta>,
    /// Primary key columns, in key order (empty if none).
    pub primary_key: Vec<String>,
    /// Foreign keys.
    pub foreign_keys: Vec<ForeignKey>,
    /// Estimated row count, if the source knows it.
    pub row_count_estimate: Option<u64>,
}

impl TableMeta {
    /// The column named `name`.
    #[must_use]
    pub fn column(&self, name: &str) -> Option<&ColumnMeta> {
        self.columns.iter().find(|c| c.name == name)
    }

    /// The Arrow schema of `projection`, in projection order. Each field carries its logical type
    /// in the field metadata (see [`LogicalType::arrow_field`]).
    ///
    /// ```
    /// use unbak_core::{ColumnMeta, Projection, TableMeta, TableRef};
    /// use unbak_types::{LogicalType, NativeType};
    ///
    /// let table = TableMeta {
    ///     table: TableRef::new("dbo", "visit"),
    ///     columns: vec![ColumnMeta {
    ///         name: "id".into(),
    ///         ordinal: 1,
    ///         native_type: NativeType::new("int"),
    ///         logical_type: Some(LogicalType::Int32),
    ///         nullable: false,
    ///     }],
    ///     primary_key: vec!["id".into()],
    ///     foreign_keys: vec![],
    ///     row_count_estimate: None,
    /// };
    /// let schema = table.arrow_schema(&Projection::new(["id"])?)?;
    /// assert_eq!(schema.fields().len(), 1);
    /// # Ok::<(), unbak_core::Error>(())
    /// ```
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unknown column and [`Error::Unsupported`] for a column whose
    /// type has no logical mapping.
    pub fn arrow_schema(&self, projection: &Projection) -> Result<SchemaRef> {
        let fields = projection
            .columns()
            .iter()
            .map(|name| {
                let column = self
                    .column(name)
                    .ok_or_else(|| Error::not_found(format!("column {name} in {}", self.table)))?;
                let logical = column.logical_type.as_ref().ok_or_else(|| {
                    Error::unsupported(format!(
                        "column {name} in {} has type {}",
                        self.table, column.native_type
                    ))
                })?;
                Ok(logical.arrow_field(name.clone(), column.nullable))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Arc::new(Schema::new(fields)))
    }
}

/// Everything a source discovered.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Catalog {
    /// A source-defined snapshot label (backup set, LSN), if any. Metadata only.
    pub snapshot: Option<String>,
    /// Discovered tables.
    pub tables: Vec<TableMeta>,
}

impl Catalog {
    /// The table `table`.
    #[must_use]
    pub fn table(&self, table: &TableRef) -> Option<&TableMeta> {
        self.tables.iter().find(|t| &t.table == table)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::datatypes::DataType;

    fn table() -> TableMeta {
        let col = |name: &str, ordinal, native: &str, logical| ColumnMeta {
            name: name.into(),
            ordinal,
            native_type: NativeType::new(native),
            logical_type: logical,
            nullable: true,
        };
        TableMeta {
            table: TableRef::new("dbo", "t"),
            columns: vec![
                col("a", 1, "int", Some(LogicalType::Int32)),
                col("b", 2, "date", Some(LogicalType::Date)),
                col("x", 3, "xml", None),
            ],
            primary_key: vec![],
            foreign_keys: vec![],
            row_count_estimate: Some(3),
        }
    }

    #[test]
    fn schema_follows_projection_order() -> Result<()> {
        let schema = table().arrow_schema(&Projection::new(["b", "a"])?)?;
        let types: Vec<_> = schema
            .fields()
            .iter()
            .map(|f| f.data_type().clone())
            .collect();
        assert_eq!(types, vec![DataType::Date32, DataType::Int32]);
        Ok(())
    }

    #[test]
    fn unknown_and_unmapped_columns_are_errors() -> Result<()> {
        let t = table();
        assert!(matches!(
            t.arrow_schema(&Projection::new(["zz"])?),
            Err(Error::NotFound { .. })
        ));
        assert!(matches!(
            t.arrow_schema(&Projection::new(["x"])?),
            Err(Error::Unsupported { .. })
        ));
        let catalog = Catalog {
            snapshot: None,
            tables: vec![t],
        };
        assert!(catalog.table(&TableRef::new("dbo", "t")).is_some());
        assert!(catalog.table(&TableRef::new("dbo", "u")).is_none());
        Ok(())
    }
}
