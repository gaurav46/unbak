//! Deny-by-default selections, projections, read plans, and deterministic partition identity.

use std::collections::{BTreeSet, HashMap};
use std::fmt;

use sha2::{Digest, Sha256};

use crate::catalog::{TableId, TableMeta};
use crate::error::{Error, Result};

/// Domain-separation prefix for canonical `PartitionId` SHA-256 hashing.
const PARTITION_ID_DOMAIN: &[u8] = b"unbak:partition:v0\0";

/// Non-empty, deduplicated column projection enforcing deny-by-default (ADR 0006).
///
/// A `Projection` can only be constructed with at least one unique column name, guaranteeing at
/// the type level that neither [`Selection`] nor [`SampleRequest`] can ever request an
/// unrestricted "select all" read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Projection {
    columns: Vec<String>,
    indices: Option<Vec<usize>>,
}

impl Projection {
    /// Construct a validated non-empty projection from an ordered list of column names.
    ///
    /// # Errors
    /// Returns [`Error::EmptyProjection`] if `columns` is empty, or [`Error::InvalidInput`] if
    /// any column name is empty or duplicated.
    pub fn new(columns: Vec<String>) -> Result<Self> {
        validate_column_names(&columns, "<unspecified>")?;
        Ok(Self {
            columns,
            indices: None,
        })
    }

    /// Construct a validated non-empty projection for a specific table (used for clear errors).
    ///
    /// # Errors
    /// Returns [`Error::EmptyProjection`] if `columns` is empty, or [`Error::InvalidInput`] if
    /// any column name is empty or duplicated.
    pub fn for_table(table: &TableId, columns: Vec<String>) -> Result<Self> {
        validate_column_names(&columns, &table.to_string())?;
        Ok(Self {
            columns,
            indices: None,
        })
    }

    /// Construct a validated projection with pre-resolved zero-based source column indices.
    ///
    /// # Errors
    /// Returns [`Error::EmptyProjection`] if `columns` is empty, or [`Error::InvalidInput`] if
    /// `indices.len() != columns.len()`, or if names/indices contain duplicates.
    pub fn with_indices(columns: Vec<String>, indices: Vec<usize>) -> Result<Self> {
        validate_column_names(&columns, "<unspecified>")?;
        if indices.len() != columns.len() {
            return Err(Error::data(
                "Projection::with_indices",
                format!(
                    "column count ({}) does not match index count ({})",
                    columns.len(),
                    indices.len()
                ),
            ));
        }
        let mut seen = BTreeSet::new();
        for &idx in &indices {
            if !seen.insert(idx) {
                return Err(Error::data(
                    "Projection::with_indices",
                    format!("duplicate column index {idx} in projection"),
                ));
            }
        }
        Ok(Self {
            columns,
            indices: Some(indices),
        })
    }

    /// Resolve column indices against a discovered [`TableMeta`], returning a new [`Projection`]
    /// populated with those indices in projection order.
    ///
    /// # Errors
    /// Returns [`Error::UnknownColumn`] if any projected column is missing from `table`.
    pub fn resolve(&self, table: &TableMeta) -> Result<Self> {
        let mut col_index: HashMap<&str, usize> = HashMap::with_capacity(table.columns.len());
        for (idx, col) in table.columns.iter().enumerate() {
            col_index.entry(col.name.as_str()).or_insert(idx);
        }

        let mut indices = Vec::with_capacity(self.columns.len());
        for col_name in &self.columns {
            let &pos = col_index
                .get(col_name.as_str())
                .ok_or_else(|| Error::UnknownColumn {
                    table: table.id.to_string(),
                    column: col_name.clone(),
                })?;
            indices.push(pos);
        }
        Ok(Self {
            columns: self.columns.clone(),
            indices: Some(indices),
        })
    }

    /// Ordered projected column names.
    pub fn columns(&self) -> &[String] {
        &self.columns
    }

    /// Optional resolved zero-based column indices in projection order.
    pub fn indices(&self) -> Option<&[usize]> {
        self.indices.as_deref()
    }

    /// Number of projected columns (always `>= 1`).
    pub fn len(&self) -> usize {
        self.columns.len()
    }

    /// Always returns `false` because a `Projection` is non-empty by construction.
    pub fn is_empty(&self) -> bool {
        self.columns.is_empty()
    }

    /// Returns `true` if `column` is present in this projection.
    pub fn contains(&self, column: &str) -> bool {
        self.columns.iter().any(|c| c == column)
    }
}

fn validate_column_names(columns: &[String], table_label: &str) -> Result<()> {
    if columns.is_empty() {
        return Err(Error::EmptyProjection {
            table: table_label.to_owned(),
        });
    }
    let mut seen = BTreeSet::new();
    for col in columns {
        if col.is_empty() {
            return Err(Error::data(
                "Projection",
                format!("empty column name in projection for table `{table_label}`"),
            ));
        }
        if !seen.insert(col.as_str()) {
            return Err(Error::data(
                "Projection",
                format!("duplicate column `{col}` in projection for table `{table_label}`"),
            ));
        }
    }
    Ok(())
}

/// Approved table selection passed to [`crate::Source::plan`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selection {
    /// Target source table.
    pub table: TableId,
    /// Mandatory non-empty projection (deny-by-default, ADR 0006).
    pub projection: Projection,
    /// Optional row filter expression (SQL/DataFusion syntax, evaluated on Arrow or pushed down).
    pub row_predicate: Option<String>,
}

impl Selection {
    /// Create a [`Selection`] with a required [`Projection`] and no row predicate.
    pub fn new(table: TableId, projection: Projection) -> Self {
        Self {
            table,
            projection,
            row_predicate: None,
        }
    }

    /// Attach an optional row predicate string.
    #[must_use]
    pub fn with_row_predicate(mut self, predicate: impl Into<String>) -> Self {
        self.row_predicate = Some(predicate.into());
        self
    }
}

/// Bounded sampling request passed to [`crate::Source::sample`] for classification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SampleRequest {
    /// Target source table.
    pub table: TableId,
    /// Mandatory non-empty column projection to sample.
    pub projection: Projection,
    /// Maximum number of rows to emit across the sample stream.
    pub max_rows: usize,
}

impl SampleRequest {
    /// Create a [`SampleRequest`] with an explicit projection and positive row limit.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] if `max_rows == 0`.
    pub fn new(table: TableId, projection: Projection, max_rows: usize) -> Result<Self> {
        if max_rows == 0 {
            return Err(Error::data(
                "SampleRequest::new",
                format!("max_rows must be positive for table `{table}`"),
            ));
        }
        Ok(Self {
            table,
            projection,
            max_rows,
        })
    }
}

/// Strategy chosen by [`crate::Source::plan`] for reading a table or backup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReadMode {
    /// Sequential streaming over backup stripes and compressed-block ranges.
    Streaming,
    /// Targeted range reads over selected table extents (e.g., via IAM chains).
    Selective,
    /// Columnstore rowgroup reads.
    Columnstore,
}

/// Deterministic, data-only description of a single partition's input bounds (ADR 0010).
///
/// Must never include wall-clock timestamps, random IDs, run IDs, or worker identifiers.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PartitionSpec {
    /// Streaming backup partition covering `(stripe, [start_block, end_block))`.
    Streaming {
        /// Zero-based backup stripe index.
        stripe: u32,
        /// Inclusive starting compressed-block index.
        start_block: u64,
        /// Exclusive ending compressed-block index.
        end_block: u64,
    },
    /// Selective IAM-guided partition covering `(file_id, [start_extent, end_extent))`.
    Selective {
        /// Database file id.
        file_id: u16,
        /// Inclusive starting extent id.
        start_extent: u64,
        /// Exclusive ending extent id.
        end_extent: u64,
    },
    /// Columnstore partition covering rowgroup range `[start_rowgroup, end_rowgroup)`.
    Columnstore {
        /// Inclusive starting rowgroup index.
        start_rowgroup: u64,
        /// Exclusive ending rowgroup index.
        end_rowgroup: u64,
    },
    /// Generic deterministic byte or row range for live SQL, test, or future sources.
    Range {
        /// Zero-based partition ordinal.
        ordinal: u64,
        /// Inclusive starting offset or row index.
        start_offset: u64,
        /// Exclusive ending offset or row index.
        end_offset: u64,
    },
}

/// Deterministic SHA-256 identifier of a [`Partition`], computed strictly from data-only fields.
///
/// Canonical byte framing (`v0`):
/// 1. Domain prefix `b"unbak:partition:v0\0"`
/// 2. `source_kind` (u32 BE len + UTF-8)
/// 3. `selection.table.schema` (u32 BE len + UTF-8)
/// 4. `selection.table.name` (u32 BE len + UTF-8)
/// 5. `selection.projection.columns` (u32 BE count, then each column as u32 BE len + UTF-8)
/// 6. `selection.row_predicate` (`0u8` if `None`; `1u8` + u32 BE len + UTF-8 if `Some`)
/// 7. `spec` variant tag + fixed-width big-endian integer fields:
///    - `Streaming`: `1u8`, `stripe: u32`, `start_block: u64`, `end_block: u64`
///    - `Selective`: `2u8`, `file_id: u16`, `start_extent: u64`, `end_extent: u64`
///    - `Columnstore`: `3u8`, `start_rowgroup: u64`, `end_rowgroup: u64`
///    - `Range`: `4u8`, `ordinal: u64`, `start_offset: u64`, `end_offset: u64`
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PartitionId([u8; 32]);

impl PartitionId {
    /// Compute the deterministic `PartitionId` from `source_kind`, `selection`, and `spec`.
    pub fn compute(source_kind: &str, selection: &Selection, spec: &PartitionSpec) -> Self {
        let mut hasher = Sha256::new();
        hasher.update(PARTITION_ID_DOMAIN);
        hash_str(&mut hasher, source_kind);
        hash_str(&mut hasher, &selection.table.schema);
        hash_str(&mut hasher, &selection.table.name);

        let cols = selection.projection.columns();
        let col_count = u32::try_from(cols.len()).unwrap_or(u32::MAX);
        hasher.update(col_count.to_be_bytes());
        for col in cols {
            hash_str(&mut hasher, col);
        }

        match &selection.row_predicate {
            None => hasher.update([0u8]),
            Some(pred) => {
                hasher.update([1u8]);
                hash_str(&mut hasher, pred);
            }
        }

        match *spec {
            PartitionSpec::Streaming {
                stripe,
                start_block,
                end_block,
            } => {
                hasher.update([1u8]);
                hasher.update(stripe.to_be_bytes());
                hasher.update(start_block.to_be_bytes());
                hasher.update(end_block.to_be_bytes());
            }
            PartitionSpec::Selective {
                file_id,
                start_extent,
                end_extent,
            } => {
                hasher.update([2u8]);
                hasher.update(file_id.to_be_bytes());
                hasher.update(start_extent.to_be_bytes());
                hasher.update(end_extent.to_be_bytes());
            }
            PartitionSpec::Columnstore {
                start_rowgroup,
                end_rowgroup,
            } => {
                hasher.update([3u8]);
                hasher.update(start_rowgroup.to_be_bytes());
                hasher.update(end_rowgroup.to_be_bytes());
            }
            PartitionSpec::Range {
                ordinal,
                start_offset,
                end_offset,
            } => {
                hasher.update([4u8]);
                hasher.update(ordinal.to_be_bytes());
                hasher.update(start_offset.to_be_bytes());
                hasher.update(end_offset.to_be_bytes());
            }
        }

        let digest = hasher.finalize();
        let mut out = [0u8; 32];
        out.copy_from_slice(&digest);
        Self(out)
    }

    /// Borrow the raw 32-byte SHA-256 digest.
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// Format the digest as a 64-character lowercase hexadecimal string.
    pub fn to_hex(&self) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut s = String::with_capacity(64);
        for &b in &self.0 {
            s.push(char::from(HEX[usize::from(b >> 4)]));
            s.push(char::from(HEX[usize::from(b & 0x0f)]));
        }
        s
    }
}

fn hash_str(hasher: &mut Sha256, value: &str) {
    let bytes = value.as_bytes();
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    hasher.update(len.to_be_bytes());
    hasher.update(bytes);
}

impl fmt::Display for PartitionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for PartitionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "PartitionId({})", self.to_hex())
    }
}

/// Independent, leaseable unit of work produced by [`crate::Source::plan`] and executed by a
/// worker via [`crate::Source::read`] and [`crate::Sink::write`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Partition {
    /// Deterministic data-only partition identifier.
    pub id: PartitionId,
    /// Selection (table, projection, predicate) to apply when reading this partition.
    pub selection: Selection,
    /// Input bounds describing this partition.
    pub spec: PartitionSpec,
    /// Optional estimated input byte size of this partition.
    pub estimated_bytes: Option<u64>,
}

impl Partition {
    /// Construct a [`Partition`] and automatically compute its deterministic [`PartitionId`].
    pub fn new(
        source_kind: &str,
        selection: Selection,
        spec: PartitionSpec,
        estimated_bytes: Option<u64>,
    ) -> Self {
        let id = PartitionId::compute(source_kind, &selection, &spec);
        Self {
            id,
            selection,
            spec,
            estimated_bytes,
        }
    }
}

/// Output of [`crate::Source::plan`]: read strategy, deterministic partition list, cost estimates,
/// and non-fatal planning warnings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadPlan {
    /// Selected read mode.
    pub mode: ReadMode,
    /// Ordered list of independent partitions to execute.
    pub partitions: Vec<Partition>,
    /// Optional total estimated input bytes across all partitions.
    pub estimated_bytes: Option<u64>,
    /// Optional total estimated output rows across all partitions.
    pub estimated_rows: Option<u64>,
    /// Human-readable planning warnings (must never contain row values).
    pub warnings: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_and_duplicate_projections_are_rejected() {
        assert!(matches!(
            Projection::new(vec![]),
            Err(Error::EmptyProjection { .. })
        ));
        assert!(matches!(
            Projection::new(vec!["id".to_owned(), "id".to_owned()]),
            Err(Error::InvalidInput { .. })
        ));
        assert!(matches!(
            Projection::new(vec![String::new()]),
            Err(Error::InvalidInput { .. })
        ));
    }

    #[test]
    fn partition_id_matches_independently_computed_sha256_vector() {
        let sel = Selection::new(
            TableId::new("dbo", "orders"),
            Projection::new(vec!["order_id".to_owned(), "total_cents".to_owned()])
                .expect("projection"),
        )
        .with_row_predicate("order_id > 0");
        let spec = PartitionSpec::Streaming {
            stripe: 0,
            start_block: 10,
            end_block: 20,
        };

        let id = PartitionId::compute("mssql-bak", &sel, &spec);
        assert_eq!(
            id.to_hex(),
            "e1cdb3e06ace42a75cf54dcb6ea05d88a9cf2ef704a52ac7f28ecb65faac287a"
        );
    }

    #[test]
    fn partition_id_length_prefixing_prevents_boundary_collisions() {
        let proj = Projection::new(vec!["id".to_owned()]).expect("projection");
        let spec = PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 10,
        };
        let a = PartitionId::compute(
            "mssql-bak",
            &Selection::new(TableId::new("ab", "c"), proj.clone()),
            &spec,
        );
        let b = PartitionId::compute(
            "mssql-bak",
            &Selection::new(TableId::new("a", "bc"), proj),
            &spec,
        );
        assert_ne!(a, b);
    }

    #[test]
    fn sample_request_rejects_zero_max_rows() {
        let table = TableId::new("dbo", "orders");
        let proj = Projection::new(vec!["order_id".to_owned()]).expect("projection");
        assert!(matches!(
            SampleRequest::new(table.clone(), proj.clone(), 0),
            Err(Error::InvalidInput { .. })
        ));
        let ok = SampleRequest::new(table, proj, 100).expect("positive max_rows");
        assert_eq!(ok.max_rows, 100);
    }

    #[test]
    fn projection_with_indices_resolve_and_accessors() {
        let proj = Projection::with_indices(vec!["b".to_owned(), "a".to_owned()], vec![1, 0])
            .expect("valid with_indices");
        assert_eq!(proj.indices(), Some(&[1, 0][..]));
        assert_eq!(proj.len(), 2);
        assert!(!proj.is_empty());
        assert!(proj.contains("a"));
        assert!(!proj.contains("z"));

        assert!(matches!(
            Projection::with_indices(vec!["a".to_owned()], vec![0, 1]),
            Err(Error::InvalidInput { .. })
        ));
        assert!(matches!(
            Projection::with_indices(vec!["a".to_owned(), "b".to_owned()], vec![0, 0]),
            Err(Error::InvalidInput { .. })
        ));

        let table = TableMeta {
            id: TableId::new("dbo", "orders"),
            columns: vec![crate::catalog::ColumnMeta {
                name: "a".to_owned(),
                ordinal: 0,
                native_type: unbak_types::NativeType::new("int"),
                logical_type: unbak_types::LogicalType::Int32,
                nullable: false,
                is_primary_key: true,
            }],
            primary_key: vec!["a".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };
        let resolved = Projection::new(vec!["a".to_owned()])
            .expect("proj")
            .resolve(&table)
            .expect("resolve");
        assert_eq!(resolved.indices(), Some(&[0][..]));

        let err = Projection::new(vec!["missing".to_owned()])
            .expect("proj")
            .resolve(&table)
            .expect_err("unknown col must fail");
        assert!(matches!(err, Error::UnknownColumn { .. }));
    }

    #[test]
    fn projection_resolve_preserves_order_and_first_match_for_duplicate_columns() {
        let make_col = |name: &str, ordinal: u32, logical_type| crate::catalog::ColumnMeta {
            name: name.to_owned(),
            ordinal,
            native_type: unbak_types::NativeType::new("int"),
            logical_type,
            nullable: false,
            is_primary_key: ordinal == 0,
        };
        let table = TableMeta {
            id: TableId::new("dbo", "clinical"),
            columns: vec![
                make_col("id", 0, unbak_types::LogicalType::Int64),
                make_col("dup", 1, unbak_types::LogicalType::Int32),
                make_col("code", 2, unbak_types::LogicalType::Utf8),
                make_col("dup", 3, unbak_types::LogicalType::Int64),
            ],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let proj = Projection::new(vec!["code".to_owned(), "dup".to_owned(), "id".to_owned()])
            .expect("proj");
        let resolved = proj.resolve(&table).expect("resolve");
        assert_eq!(resolved.columns(), &["code", "dup", "id"]);
        // Duplicate column `dup` must resolve to its first occurrence (index 1, not 3).
        assert_eq!(resolved.indices(), Some(&[2, 1, 0][..]));
    }

    #[test]
    fn projection_resolve_reports_first_missing_column_in_projection_order() {
        let table = TableMeta {
            id: TableId::new("dbo", "clinical"),
            columns: vec![crate::catalog::ColumnMeta {
                name: "id".to_owned(),
                ordinal: 0,
                native_type: unbak_types::NativeType::new("bigint"),
                logical_type: unbak_types::LogicalType::Int64,
                nullable: false,
                is_primary_key: true,
            }],
            primary_key: vec!["id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: None,
            estimated_bytes: None,
        };

        let proj = Projection::new(vec![
            "id".to_owned(),
            "missing_first".to_owned(),
            "missing_second".to_owned(),
        ])
        .expect("proj");
        let err = proj.resolve(&table).expect_err("must report unknown col");
        assert!(matches!(
            err,
            Error::UnknownColumn {
                ref table,
                ref column,
            } if table == "dbo.clinical" && column == "missing_first"
        ));
    }

    #[test]
    fn partition_id_covers_all_specs_bytes_display_and_debug() {
        let sel = Selection::new(
            TableId::new("dbo", "orders"),
            Projection::new(vec!["id".to_owned()]).expect("proj"),
        );
        let id_sel = PartitionId::compute(
            "mssql-bak",
            &sel,
            &PartitionSpec::Selective {
                file_id: 1,
                start_extent: 0,
                end_extent: 64,
            },
        );
        let id_cs = PartitionId::compute(
            "mssql-bak",
            &sel,
            &PartitionSpec::Columnstore {
                start_rowgroup: 0,
                end_rowgroup: 4,
            },
        );
        assert_ne!(id_sel, id_cs);
        assert_eq!(id_cs.as_bytes().len(), 32);
        assert_eq!(id_cs.to_string(), id_cs.to_hex());
        assert_eq!(
            format!("{id_cs:?}"),
            format!("PartitionId({})", id_cs.to_hex())
        );
    }
}
