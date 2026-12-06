//! Selections, read plans and partitions.

use std::collections::BTreeSet;

use arrow::datatypes::SchemaRef;

use crate::error::{Error, Result};
use crate::ids::{PartitionId, TableRef};

/// The columns to read from one table. **Mandatory and non-empty**: there is no "all columns"
/// value, so deny-by-default (ADR 0006) holds at the type level. A source must not decode a
/// column that is not in the projection.
///
/// ```
/// use unbak_core::Projection;
///
/// let p = Projection::new(["id", "visit_date"])?;
/// assert_eq!(p.columns(), ["id", "visit_date"]);
/// assert!(Projection::new(Vec::<String>::new()).is_err());
/// assert!(Projection::new(["id", "id"]).is_err());
/// # Ok::<(), unbak_core::Error>(())
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Projection(Vec<String>);

impl Projection {
    /// A projection of `columns`, in output order.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] if `columns` is empty, has an empty name or a duplicate.
    pub fn new<I, S>(columns: I) -> Result<Self>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let columns: Vec<String> = columns.into_iter().map(Into::into).collect();
        if columns.is_empty() {
            return Err(Error::invalid_input(
                "projection",
                "must name at least one column",
            ));
        }
        if columns.iter().any(String::is_empty) {
            return Err(Error::invalid_input("projection", "empty column name"));
        }
        let mut seen = BTreeSet::new();
        if let Some(dup) = columns.iter().find(|c| !seen.insert(c.as_str())) {
            return Err(Error::invalid_input(
                "projection",
                format!("column {dup} is listed twice"),
            ));
        }
        Ok(Self(columns))
    }

    /// The columns, in output order.
    #[must_use]
    pub fn columns(&self) -> &[String] {
        &self.0
    }

    /// `true` if `column` is projected.
    #[must_use]
    pub fn contains(&self, column: &str) -> bool {
        self.0.iter().any(|c| c == column)
    }
}

/// One table and its projection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableSelection {
    /// The table.
    pub table: TableRef,
    /// The columns to read.
    pub projection: Projection,
}

/// What a run reads: the output of the policy compiler. Row predicates join in P1 (ADR 0011
/// open items).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selection {
    tables: Vec<TableSelection>,
}

impl Selection {
    /// A selection of `tables`.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] if `tables` is empty or names a table twice.
    pub fn new(tables: Vec<TableSelection>) -> Result<Self> {
        if tables.is_empty() {
            return Err(Error::invalid_input(
                "selection",
                "must name at least one table",
            ));
        }
        let mut seen = BTreeSet::new();
        if let Some(dup) = tables.iter().find(|t| !seen.insert(&t.table)) {
            return Err(Error::invalid_input(
                "selection",
                format!("table {} is listed twice", dup.table),
            ));
        }
        Ok(Self { tables })
    }

    /// The selected tables.
    #[must_use]
    pub fn tables(&self) -> &[TableSelection] {
        &self.tables
    }

    /// The projection of `table`, if selected.
    #[must_use]
    pub fn projection(&self, table: &TableRef) -> Option<&Projection> {
        self.tables
            .iter()
            .find(|t| &t.table == table)
            .map(|t| &t.projection)
    }
}

/// A request for sample rows (classification).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SampleRequest {
    /// The table.
    pub table: TableRef,
    /// The columns to sample.
    pub projection: Projection,
    /// Upper bound on rows returned.
    pub max_rows: u32,
}

/// One independently readable unit of work (ADR 0010).
///
/// The `descriptor` is source-defined bytes (for example a stripe and compressed-block range)
/// that the source's [`crate::Source::read`] understands. The [`PartitionId`] is derived from
/// the source kind, table and descriptor only, so it is the same on every re-plan of the same
/// input.
///
/// ```
/// use unbak_core::{Partition, TableRef};
///
/// let a = Partition::new("mssql-bak", b"stripe=0;blocks=0..16".to_vec());
/// let b = Partition::new("mssql-bak", b"stripe=0;blocks=0..16".to_vec());
/// assert_eq!(a.id(), b.id());
/// let c = a.clone().with_table(TableRef::new("dbo", "t"));
/// assert_ne!(a.id(), c.id());
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Partition {
    id: PartitionId,
    source_kind: String,
    table: Option<TableRef>,
    descriptor: Vec<u8>,
    size_hint_bytes: Option<u64>,
}

impl Partition {
    /// A partition not tied to one table (for example a streaming-mode block range).
    #[must_use]
    pub fn new(source_kind: impl Into<String>, descriptor: Vec<u8>) -> Self {
        let source_kind = source_kind.into();
        Self {
            id: PartitionId::derive(&source_kind, None, &descriptor),
            source_kind,
            table: None,
            descriptor,
            size_hint_bytes: None,
        }
    }

    /// Ties the partition to one table (selective or columnstore mode). Re-derives the id.
    #[must_use]
    pub fn with_table(self, table: TableRef) -> Self {
        Self {
            id: PartitionId::derive(&self.source_kind, Some(&table), &self.descriptor),
            table: Some(table),
            ..self
        }
    }

    /// Sets the estimated input size, used for scheduling. Not part of the id.
    #[must_use]
    pub fn with_size_hint(self, bytes: u64) -> Self {
        Self {
            size_hint_bytes: Some(bytes),
            ..self
        }
    }

    /// The deterministic id.
    #[must_use]
    pub fn id(&self) -> PartitionId {
        self.id
    }

    /// The source kind that planned it.
    #[must_use]
    pub fn source_kind(&self) -> &str {
        &self.source_kind
    }

    /// The table, for single-table partitions.
    #[must_use]
    pub fn table(&self) -> Option<&TableRef> {
        self.table.as_ref()
    }

    /// The source-defined descriptor.
    #[must_use]
    pub fn descriptor(&self) -> &[u8] {
        &self.descriptor
    }

    /// The estimated input size.
    #[must_use]
    pub fn size_hint_bytes(&self) -> Option<u64> {
        self.size_hint_bytes
    }
}

/// How a source will read the input.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum ReadMode {
    /// Scan large contiguous ranges (most of the input is selected).
    Streaming,
    /// Follow allocation chains of a few tables.
    Selective,
    /// Read columnstore rowgroups.
    Columnstore,
    /// Query a live database.
    Query,
}

/// A non-fatal note from planning (identifiers and counts only, never values).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanWarning {
    /// Stable machine-readable code, for example `fuzzy_backup`.
    pub code: String,
    /// Human-readable message.
    pub message: String,
}

/// The Arrow schema a planned table produces.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedTable {
    /// The table.
    pub table: TableRef,
    /// The schema of its projection, in projection order.
    pub schema: SchemaRef,
}

/// The output of [`crate::Source::plan`]: partitions for workers to lease, plus the schemas they
/// produce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadPlan {
    mode: ReadMode,
    tables: Vec<PlannedTable>,
    partitions: Vec<Partition>,
    estimated_bytes: Option<u64>,
    warnings: Vec<PlanWarning>,
}

impl ReadPlan {
    /// A plan.
    ///
    /// # Errors
    /// [`Error::InvalidInput`] if two partitions share an id or a table is planned twice.
    pub fn new(
        mode: ReadMode,
        tables: Vec<PlannedTable>,
        partitions: Vec<Partition>,
    ) -> Result<Self> {
        let mut ids = BTreeSet::new();
        if let Some(dup) = partitions.iter().find(|p| !ids.insert(p.id())) {
            return Err(Error::invalid_input(
                "read plan",
                format!("partition {} appears twice", dup.id()),
            ));
        }
        let mut names = BTreeSet::new();
        if let Some(dup) = tables.iter().find(|t| !names.insert(&t.table)) {
            return Err(Error::invalid_input(
                "read plan",
                format!("table {} is planned twice", dup.table),
            ));
        }
        Ok(Self {
            mode,
            tables,
            partitions,
            estimated_bytes: None,
            warnings: Vec::new(),
        })
    }

    /// Sets the estimated bytes to read.
    #[must_use]
    pub fn with_estimated_bytes(self, bytes: u64) -> Self {
        Self {
            estimated_bytes: Some(bytes),
            ..self
        }
    }

    /// Adds a warning.
    #[must_use]
    pub fn with_warning(self, warning: PlanWarning) -> Self {
        let mut warnings = self.warnings;
        warnings.push(warning);
        Self { warnings, ..self }
    }

    /// The read mode.
    #[must_use]
    pub fn mode(&self) -> ReadMode {
        self.mode
    }

    /// Planned tables and their schemas.
    #[must_use]
    pub fn tables(&self) -> &[PlannedTable] {
        &self.tables
    }

    /// The partitions, in plan order.
    #[must_use]
    pub fn partitions(&self) -> &[Partition] {
        &self.partitions
    }

    /// Estimated bytes to read.
    #[must_use]
    pub fn estimated_bytes(&self) -> Option<u64> {
        self.estimated_bytes
    }

    /// Planning warnings.
    #[must_use]
    pub fn warnings(&self) -> &[PlanWarning] {
        &self.warnings
    }
}

/// What a source can do beyond the mandatory contract (projection is always mandatory).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[allow(clippy::struct_excessive_bools)]
pub struct SourceCaps {
    /// Evaluates row predicates itself (live SQL sources).
    pub predicate_pushdown: bool,
    /// Plans more than one partition per run.
    pub partitionable: bool,
    /// Supports [`crate::Source::sample`].
    pub sampling: bool,
    /// Supports incremental / CDC reads (P4).
    pub incremental: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_rejects_empty_and_duplicates() -> Result<()> {
        assert!(Selection::new(vec![]).is_err());
        let t = TableSelection {
            table: TableRef::new("dbo", "t"),
            projection: Projection::new(["a"])?,
        };
        assert!(Selection::new(vec![t.clone(), t.clone()]).is_err());
        let s = Selection::new(vec![t])?;
        assert!(
            s.projection(&TableRef::new("dbo", "t"))
                .is_some_and(|p| p.contains("a"))
        );
        assert!(s.projection(&TableRef::new("dbo", "u")).is_none());
        Ok(())
    }

    #[test]
    fn projection_rejects_empty_names() {
        assert!(Projection::new([""]).is_err());
    }

    #[test]
    fn read_plan_rejects_duplicate_partitions() -> Result<()> {
        let p = Partition::new("k", vec![1, 2]);
        assert!(ReadPlan::new(ReadMode::Streaming, vec![], vec![p.clone(), p.clone()]).is_err());
        let plan = ReadPlan::new(
            ReadMode::Streaming,
            vec![],
            vec![
                p.clone(),
                p.with_size_hint(7).with_table(TableRef::new("s", "t")),
            ],
        )?
        .with_estimated_bytes(10)
        .with_warning(PlanWarning {
            code: "fuzzy_backup".into(),
            message: "3 pages changed during backup".into(),
        });
        assert_eq!(plan.partitions().len(), 2);
        assert_eq!(
            plan.partitions()
                .get(1)
                .and_then(Partition::size_hint_bytes),
            Some(7)
        );
        assert_eq!(plan.estimated_bytes(), Some(10));
        assert_eq!(plan.warnings().len(), 1);
        assert_eq!(plan.mode(), ReadMode::Streaming);
        Ok(())
    }

    #[test]
    fn size_hint_does_not_change_the_id() {
        let p = Partition::new("k", vec![9]);
        assert_eq!(p.id(), p.clone().with_size_hint(100).id());
        assert_eq!(p.source_kind(), "k");
        assert_eq!(p.descriptor(), [9]);
        assert!(p.table().is_none());
    }
}
