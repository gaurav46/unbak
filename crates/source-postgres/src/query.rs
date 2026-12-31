//! Injection-safe PostgreSQL `COPY (SELECT ...) TO STDOUT (FORMAT binary)` query generator.
//!
//! Enforces both **projection pushdown** (ADR 0006) and **predicate pushdown** at the SQL layer:
//! - Every schema, table, and column identifier is strictly quoted with `"..."` (doubling internal
//!   quotes and rejecting empty identifiers or embedded NUL bytes).
//! - Every row predicate is parsed into a bounded [`unbak_policy::PredicateExpr`] AST, validated
//!   against the discovered [`unbak_core::TableMeta`], and rendered cleanly into PostgreSQL SQL
//!   (supporting both direct predicates and [`unbak_policy::PolicyCompiler`] `NOT COALESCE((...),
//!   FALSE)` exclusion conjunctions).

use std::collections::BTreeSet;

use arrow_array::builder::{BooleanBufferBuilder, BooleanBuilder};
use arrow_array::{Array, BooleanArray, Int16Array, Int32Array, Int64Array, RecordBatch};
use arrow_schema::{DataType, Schema};
use unbak_core::{Error as CoreError, Selection, TableId, TableMeta};
use unbak_policy::{BoundPredicate, CompareOp, Literal, PredicateExpr, RowPredicate};

use crate::error::{PgResult, PgSourceError};

/// Strictly quote a PostgreSQL SQL identifier (`"..."`, doubling internal double quotes).
///
/// Rejects empty identifiers and ASCII control characters (`< 0x20` or `0x7F`, including `\0`,
/// `\r`, `\n`, `\t`).
///
/// # Errors
/// Returns [`PgSourceError::InvalidIdentifier`] if `ident` is empty or contains ASCII control
/// characters.
pub fn quote_ident(ident: &str) -> PgResult<String> {
    if ident.is_empty() {
        return Err(PgSourceError::InvalidIdentifier {
            reason: "identifier must not be empty",
        });
    }
    if ident.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return Err(PgSourceError::InvalidIdentifier {
            reason: "identifier must not contain ASCII control characters",
        });
    }

    let mut out = String::with_capacity(ident.len() + 2);
    out.push('"');
    for ch in ident.chars() {
        if ch == '"' {
            out.push('"');
            out.push('"');
        } else {
            out.push(ch);
        }
    }
    out.push('"');
    Ok(out)
}

/// Strictly quote a PostgreSQL string literal safely under both `standard_conforming_strings = on`
/// and `standard_conforming_strings = off`.
///
/// - Strings without backslashes are emitted as `'...'` with internal `'` doubled.
/// - Strings containing `\` are emitted as PostgreSQL escape strings (`E'...'`) with `\` doubled
///   (`\\`) and `'` doubled (`''`), preventing backslash quote-escape injection even on legacy
///   PostgreSQL configurations.
/// - Embedded NUL (`\0`) bytes are rejected.
///
/// # Errors
/// Returns [`PgSourceError::InvalidPredicate`] if `value` contains a NUL byte.
pub fn quote_literal(table: &str, value: &str) -> PgResult<String> {
    if value.as_bytes().contains(&0) {
        return Err(PgSourceError::InvalidPredicate {
            table: table.to_owned(),
            reason: "string literal must not contain NUL bytes".to_owned(),
        });
    }
    if value.contains('\\') {
        let mut out = String::with_capacity(value.len() + 4);
        out.push_str("E'");
        for ch in value.chars() {
            match ch {
                '\'' => out.push_str("''"),
                '\\' => out.push_str("\\\\"),
                _ => out.push(ch),
            }
        }
        out.push('\'');
        return Ok(out);
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    Ok(out)
}

/// Deterministic half-open `[start_inclusive, end_exclusive)` key-range predicate applied to a
/// single integer partition key column.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyRangeFilter {
    /// Partition key column name.
    pub column: String,
    /// Inclusive lower bound (`"column" >= start_inclusive`).
    pub start_inclusive: i64,
    /// Optional exclusive upper bound (`"column" < end_exclusive`).
    pub end_exclusive: Option<i64>,
}

impl KeyRangeFilter {
    /// Construct and validate a half-open key-range filter `[start_inclusive, end_exclusive)`.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidPartition`] if `column` is invalid or
    /// `end_exclusive <= Some(start_inclusive)`.
    pub fn new(
        column: impl Into<String>,
        start_inclusive: i64,
        end_exclusive: Option<i64>,
    ) -> PgResult<Self> {
        let column = column.into();
        let _ = quote_ident(&column)?;
        if let Some(end) = end_exclusive
            && end <= start_inclusive
        {
            return Err(PgSourceError::InvalidPartition {
                reason: "key-range partition end_exclusive must be strictly greater than start_inclusive"
                    .to_owned(),
            });
        }
        Ok(Self {
            column,
            start_inclusive,
            end_exclusive,
        })
    }

    /// Render this key-range filter as a safe PostgreSQL `WHERE` clause fragment.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidIdentifier`] if the column name is invalid.
    pub fn to_postgres_sql(&self) -> PgResult<String> {
        let col = quote_ident(&self.column)?;
        match self.end_exclusive {
            Some(end) => Ok(format!(
                "({col} >= {} AND {col} < {end})",
                self.start_inclusive
            )),
            None => Ok(format!("({col} >= {})", self.start_inclusive)),
        }
    }

    /// Evaluate this key-range filter over an Arrow [`RecordBatch`] containing `self.column`.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidPartition`] if the key column is missing or not an integer
    /// Arrow array (`Int16`, `Int32`, `Int64`).
    pub fn evaluate_mask(&self, batch: &RecordBatch) -> PgResult<BooleanArray> {
        let col_idx =
            batch
                .schema()
                .index_of(&self.column)
                .map_err(|_| PgSourceError::InvalidPartition {
                    reason: format!("partition key column `{}` missing from batch", self.column),
                })?;
        let arr = batch.column(col_idx);
        let n = batch.num_rows();
        let mut builder = BooleanBuilder::with_capacity(n);

        let check = |val: i64| -> bool {
            val >= self.start_inclusive && self.end_exclusive.is_none_or(|end| val < end)
        };

        match arr.data_type() {
            DataType::Int16 => {
                let typed = arr.as_any().downcast_ref::<Int16Array>().ok_or_else(|| {
                    PgSourceError::InvalidPartition {
                        reason: "failed to downcast Int16 partition key array".to_owned(),
                    }
                })?;
                for i in 0..n {
                    builder.append_value(!typed.is_null(i) && check(i64::from(typed.value(i))));
                }
            }
            DataType::Int32 => {
                let typed = arr.as_any().downcast_ref::<Int32Array>().ok_or_else(|| {
                    PgSourceError::InvalidPartition {
                        reason: "failed to downcast Int32 partition key array".to_owned(),
                    }
                })?;
                for i in 0..n {
                    builder.append_value(!typed.is_null(i) && check(i64::from(typed.value(i))));
                }
            }
            DataType::Int64 => {
                let typed = arr.as_any().downcast_ref::<Int64Array>().ok_or_else(|| {
                    PgSourceError::InvalidPartition {
                        reason: "failed to downcast Int64 partition key array".to_owned(),
                    }
                })?;
                for i in 0..n {
                    builder.append_value(!typed.is_null(i) && check(typed.value(i)));
                }
            }
            other => {
                return Err(PgSourceError::InvalidPartition {
                    reason: format!(
                        "partition key column `{}` has non-integer Arrow type `{other:?}`",
                        self.column
                    ),
                });
            }
        }

        Ok(builder.finish())
    }
}

/// Deterministic PostgreSQL `ctid` lower-bound filter (`ctid > '(block,offset)'::tid`) used to
/// resume [`unbak_core::PartitionSpec::Streaming`] partitions mid-table without re-reading prior
/// heap tuples.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CtidFilter {
    /// Zero-based PostgreSQL heap block number of the last committed tuple.
    pub block: u32,
    /// One-based tuple offset within `block` of the last committed tuple.
    pub offset: u16,
}

impl CtidFilter {
    /// Construct and validate a [`CtidFilter`].
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidPartition`] if `offset == 0`.
    pub fn new(block: u32, offset: u16) -> PgResult<Self> {
        if offset == 0 {
            return Err(PgSourceError::InvalidPartition {
                reason: "ctid tuple offset must be >= 1".to_owned(),
            });
        }
        Ok(Self { block, offset })
    }

    /// Render this `ctid` filter as a safe PostgreSQL `WHERE` clause fragment.
    #[must_use]
    pub fn to_postgres_sql(&self) -> String {
        format!("(ctid > '({},{})'::tid)", self.block, self.offset)
    }
}

/// Safely parsed and schema-validated row predicate ready for PostgreSQL SQL pushdown and
/// equivalent in-memory Arrow evaluation.
#[derive(Debug, Clone)]
pub enum ParsedPredicate {
    /// Direct inclusion predicate parsed with [`RowPredicate::parse`].
    Include(RowPredicate),
    /// Conjunction of `NOT COALESCE((<exclude_pred>), FALSE)` clauses emitted by
    /// [`unbak_policy::PolicyCompiler`].
    ExcludeConjunction(Vec<RowPredicate>),
    /// Mixed conjunction combining one or more direct inclusion predicates (such as
    /// `TablePolicy::where_filter` and incremental watermarks) with one or more
    /// `NOT COALESCE((<exclude_pred>), FALSE)` exclusion clauses.
    Combined {
        /// Direct inclusion predicates (row must evaluate to `TRUE` for all; `FALSE`/`NULL` dropped).
        includes: Vec<RowPredicate>,
        /// Exclusion predicates (row is dropped if any evaluates to `TRUE`; `NULL` is not excluded).
        excludes: Vec<RowPredicate>,
    },
}

impl ParsedPredicate {
    /// Parse `raw` as either a direct [`RowPredicate`] or a [`unbak_policy::PolicyCompiler`]
    /// `NOT COALESCE((...), FALSE)` exclusion conjunction, validating that every referenced column
    /// exists in `table`.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidPredicate`] on syntax errors, injection attempts, or
    /// unknown columns.
    pub fn parse(raw: &str, table: &TableMeta) -> PgResult<Self> {
        let table_name = table.id.to_string();
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(PgSourceError::InvalidPredicate {
                table: table_name,
                reason: "row predicate must not be empty".to_owned(),
            });
        }

        let valid_cols: BTreeSet<&str> = table.columns.iter().map(|c| c.name.as_str()).collect();

        let parsed = if let Some(combined) = try_parse_exclude_or_combined(trimmed, &table_name)? {
            combined
        } else {
            let pred =
                RowPredicate::parse(trimmed).map_err(|_| PgSourceError::InvalidPredicate {
                    table: table_name.clone(),
                    reason: "row predicate failed safe AST parser validation".to_owned(),
                })?;
            Self::Include(pred)
        };

        for col in parsed.referenced_columns() {
            if !valid_cols.contains(col.as_str()) {
                return Err(PgSourceError::InvalidPredicate {
                    table: table_name,
                    reason: format!("predicate references unknown column `{col}`"),
                });
            }
        }

        Ok(parsed)
    }

    /// Collect all column names referenced by this predicate.
    #[must_use]
    pub fn referenced_columns(&self) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        match self {
            Self::Include(p) => out.extend(p.referenced_columns()),
            Self::ExcludeConjunction(list) => {
                for p in list {
                    out.extend(p.referenced_columns());
                }
            }
            Self::Combined { includes, excludes } => {
                for p in includes.iter().chain(excludes.iter()) {
                    out.extend(p.referenced_columns());
                }
            }
        }
        out
    }

    /// Render this validated predicate into an injection-safe PostgreSQL `WHERE` expression.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidPredicate`] or [`PgSourceError::InvalidIdentifier`] if any
    /// AST node contains a non-renderable literal (for example `NaN` or embedded NUL).
    pub fn to_postgres_sql(&self, table: &TableId) -> PgResult<String> {
        let table_name = table.to_string();
        match self {
            Self::Include(pred) => render_expr_sql(pred.expr(), &table_name),
            Self::ExcludeConjunction(preds) => {
                let mut rendered = Vec::with_capacity(preds.len());
                for pred in preds {
                    let inner = render_expr_sql(pred.expr(), &table_name)?;
                    rendered.push(format!("NOT COALESCE(({inner}), FALSE)"));
                }
                Ok(rendered.join(" AND "))
            }
            Self::Combined { includes, excludes } => {
                let mut rendered = Vec::with_capacity(includes.len() + excludes.len());
                for pred in includes {
                    let inner = render_expr_sql(pred.expr(), &table_name)?;
                    rendered.push(format!("({inner})"));
                }
                for pred in excludes {
                    let inner = render_expr_sql(pred.expr(), &table_name)?;
                    rendered.push(format!("NOT COALESCE(({inner}), FALSE)"));
                }
                Ok(rendered.join(" AND "))
            }
        }
    }

    /// Bind this predicate once to `schema` for repeated Arrow batch evaluation without
    /// per-batch schema scans.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidPredicate`] if any referenced column is missing from
    /// `schema` or has an incompatible Arrow data type.
    pub fn bind(&self, schema: &Schema, table: &TableId) -> PgResult<BoundParsedPredicate> {
        let table_name = table.to_string();
        match self {
            Self::Include(pred) => {
                let bound = pred
                    .bind(schema)
                    .map_err(|_| PgSourceError::InvalidPredicate {
                        table: table_name,
                        reason: "predicate binding failed against Arrow schema".to_owned(),
                    })?;
                Ok(BoundParsedPredicate::Include(bound))
            }
            Self::ExcludeConjunction(preds) => {
                let mut bound = Vec::with_capacity(preds.len());
                for pred in preds {
                    bound.push(
                        pred.bind(schema)
                            .map_err(|_| PgSourceError::InvalidPredicate {
                                table: table_name.clone(),
                                reason: "exclude predicate binding failed against Arrow schema"
                                    .to_owned(),
                            })?,
                    );
                }
                Ok(BoundParsedPredicate::ExcludeConjunction(bound))
            }
            Self::Combined { includes, excludes } => {
                let mut bound_includes = Vec::with_capacity(includes.len());
                for pred in includes {
                    bound_includes.push(pred.bind(schema).map_err(|_| {
                        PgSourceError::InvalidPredicate {
                            table: table_name.clone(),
                            reason: "include predicate binding failed against Arrow schema"
                                .to_owned(),
                        }
                    })?);
                }
                let mut bound_excludes = Vec::with_capacity(excludes.len());
                for pred in excludes {
                    bound_excludes.push(pred.bind(schema).map_err(|_| {
                        PgSourceError::InvalidPredicate {
                            table: table_name.clone(),
                            reason: "exclude predicate binding failed against Arrow schema"
                                .to_owned(),
                        }
                    })?);
                }
                Ok(BoundParsedPredicate::Combined {
                    includes: bound_includes,
                    excludes: bound_excludes,
                })
            }
        }
    }

    /// Evaluate this predicate over `batch`, returning a non-null [`BooleanArray`] keep mask.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidPredicate`] if evaluation fails on `batch`.
    pub fn evaluate_mask(&self, batch: &RecordBatch, table: &TableId) -> PgResult<BooleanArray> {
        let kind = match self {
            Self::Include(pred) => PredicateRef::Include(pred),
            Self::ExcludeConjunction(preds) => PredicateRef::ExcludeConjunction(preds),
            Self::Combined { includes, excludes } => PredicateRef::Combined { includes, excludes },
        };
        evaluate_predicate_mask(&kind, batch, table, RowPredicate::evaluate_mask)
    }
}

/// Schema-bound representation of [`ParsedPredicate`] for zero-scan Arrow batch filtering.
#[derive(Debug, Clone)]
pub enum BoundParsedPredicate {
    /// Bound direct row predicate (`keep` when predicate evaluates to `TRUE`).
    Include(BoundPredicate),
    /// Bound exclusion conjunction (`keep` when none of the exclusion clauses match).
    ExcludeConjunction(Vec<BoundPredicate>),
    /// Bound combined inclusion + exclusion conjunction.
    Combined {
        /// Bound inclusion predicates.
        includes: Vec<BoundPredicate>,
        /// Bound exclusion predicates.
        excludes: Vec<BoundPredicate>,
    },
}

impl BoundParsedPredicate {
    /// Evaluate this schema-bound predicate over `batch`, returning a non-null [`BooleanArray`]
    /// keep mask.
    ///
    /// # Errors
    /// Returns [`PgSourceError::InvalidPredicate`] if evaluation fails on `batch`.
    pub fn evaluate_mask(&self, batch: &RecordBatch, table: &TableId) -> PgResult<BooleanArray> {
        let kind = match self {
            Self::Include(pred) => PredicateRef::Include(pred),
            Self::ExcludeConjunction(preds) => PredicateRef::ExcludeConjunction(preds),
            Self::Combined { includes, excludes } => PredicateRef::Combined { includes, excludes },
        };
        evaluate_predicate_mask(&kind, batch, table, BoundPredicate::evaluate_mask)
    }
}

enum PredicateRef<'a, P> {
    Include(&'a P),
    ExcludeConjunction(&'a [P]),
    Combined {
        includes: &'a [P],
        excludes: &'a [P],
    },
}

fn evaluate_predicate_mask<P, E>(
    predicate: &PredicateRef<'_, P>,
    batch: &RecordBatch,
    table: &TableId,
    eval: impl Fn(&P, &RecordBatch) -> Result<BooleanArray, E>,
) -> PgResult<BooleanArray> {
    let table_name = table.to_string();
    match predicate {
        PredicateRef::Include(pred) => {
            eval(pred, batch).map_err(|_| PgSourceError::InvalidPredicate {
                table: table_name,
                reason: "predicate evaluation failed on Arrow batch".to_owned(),
            })
        }
        PredicateRef::ExcludeConjunction(preds) => {
            let n = batch.num_rows();
            let mut keep_builder = BooleanBufferBuilder::new(n);
            keep_builder.append_n(n, true);
            let mut keep = keep_builder.finish();
            for pred in *preds {
                let excluded = eval(pred, batch).map_err(|_| PgSourceError::InvalidPredicate {
                    table: table_name.clone(),
                    reason: "exclude predicate evaluation failed on Arrow batch".to_owned(),
                })?;
                keep = &keep & &(!excluded.values());
            }
            Ok(BooleanArray::new(keep, None))
        }
        PredicateRef::Combined { includes, excludes } => {
            let n = batch.num_rows();
            let mut keep_builder = BooleanBufferBuilder::new(n);
            keep_builder.append_n(n, true);
            let mut keep = keep_builder.finish();
            for pred in *includes {
                let included = eval(pred, batch).map_err(|_| PgSourceError::InvalidPredicate {
                    table: table_name.clone(),
                    reason: "include predicate evaluation failed on Arrow batch".to_owned(),
                })?;
                keep = &keep & included.values();
            }
            for pred in *excludes {
                let excluded = eval(pred, batch).map_err(|_| PgSourceError::InvalidPredicate {
                    table: table_name.clone(),
                    reason: "exclude predicate evaluation failed on Arrow batch".to_owned(),
                })?;
                keep = &keep & &(!excluded.values());
            }
            Ok(BooleanArray::new(keep, None))
        }
    }
}

/// Generated `COPY (SELECT ...) TO STDOUT (FORMAT binary)` query metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopyQuery {
    table: TableId,
    projected_columns: Vec<String>,
    sql: String,
}

impl CopyQuery {
    /// Complete PostgreSQL `COPY (SELECT ...) TO STDOUT (FORMAT binary)` SQL statement.
    #[must_use]
    pub fn sql(&self) -> &str {
        &self.sql
    }

    /// Ordered projected columns selected by this query (matching `Selection::projection`).
    #[must_use]
    pub fn projected_columns(&self) -> &[String] {
        &self.projected_columns
    }

    /// Target schema-qualified table identifier.
    #[must_use]
    pub fn table(&self) -> &TableId {
        &self.table
    }
}

/// Build an injection-safe PostgreSQL `COPY (SELECT ...) TO STDOUT (FORMAT binary)` query
/// with optional `ctid` checkpoint lower-bound filtering and real `ctid` system-column
/// projection for streaming resumption.
///
/// When `include_ctid` is `true`, the PostgreSQL `ctid` system column is appended as the trailing
/// selected expression (to be decoded as a 6-byte `tid` and stripped before yielding batches).
/// Whenever `include_ctid` is `true` or `ctid_after` is `Some(_)`, `ORDER BY ctid ASC` takes
/// precedence over `order_by` to guarantee monotonic `ctid` cursor ordering.
///
/// # Errors
/// Returns [`PgSourceError`] if any identifier, projected column, key-range column, `order_by`
/// column, or row predicate is invalid or unknown.
pub fn build_copy_query_with_ctid(
    table: &TableMeta,
    selection: &Selection,
    key_range: Option<&KeyRangeFilter>,
    ctid_after: Option<&CtidFilter>,
    include_ctid: bool,
    order_by: Option<&str>,
    limit: Option<usize>,
) -> PgResult<(CopyQuery, Option<ParsedPredicate>)> {
    let schema_q = quote_ident(&table.id.schema)?;
    let table_q = quote_ident(&table.id.name)?;

    // Validate every projected column against discovered catalog metadata (ADR 0006).
    let mut select_items =
        Vec::with_capacity(selection.projection.len() + usize::from(include_ctid));
    for col_name in selection.projection.columns() {
        if !table.columns.iter().any(|c| c.name == *col_name) {
            return Err(PgSourceError::Core(CoreError::UnknownColumn {
                table: table.id.to_string(),
                column: col_name.clone(),
            }));
        }
        select_items.push(quote_ident(col_name)?);
    }
    if include_ctid {
        select_items.push("ctid".to_owned());
    }

    let mut where_clauses = Vec::new();
    if let Some(kr) = key_range {
        if !table.columns.iter().any(|c| c.name == kr.column) {
            return Err(PgSourceError::Core(CoreError::UnknownColumn {
                table: table.id.to_string(),
                column: kr.column.clone(),
            }));
        }
        where_clauses.push(kr.to_postgres_sql()?);
    }

    if let Some(ctid) = ctid_after {
        where_clauses.push(ctid.to_postgres_sql());
    }

    let parsed_predicate = if let Some(ref raw_pred) = selection.row_predicate {
        let parsed = ParsedPredicate::parse(raw_pred, table)?;
        let rendered = parsed.to_postgres_sql(&table.id)?;
        where_clauses.push(format!("({rendered})"));
        Some(parsed)
    } else {
        None
    };

    let mut inner = format!(
        "SELECT {} FROM {schema_q}.{table_q}",
        select_items.join(", ")
    );

    if !where_clauses.is_empty() {
        inner.push_str(" WHERE ");
        inner.push_str(&where_clauses.join(" AND "));
    }

    if include_ctid || ctid_after.is_some() {
        inner.push_str(" ORDER BY ctid ASC");
    } else if let Some(order_col) = order_by {
        if !table.columns.iter().any(|c| c.name == order_col) {
            return Err(PgSourceError::Core(CoreError::UnknownColumn {
                table: table.id.to_string(),
                column: order_col.to_owned(),
            }));
        }
        let order_q = quote_ident(order_col)?;
        inner.push_str(" ORDER BY ");
        inner.push_str(&order_q);
        inner.push_str(" ASC");
    }

    if let Some(max_rows) = limit {
        inner.push_str(" LIMIT ");
        inner.push_str(&max_rows.to_string());
    }

    let sql = format!("COPY ({inner}) TO STDOUT (FORMAT binary)");
    let query = CopyQuery {
        table: table.id.clone(),
        projected_columns: selection.projection.columns().to_vec(),
        sql,
    };

    Ok((query, parsed_predicate))
}

fn try_parse_exclude_or_combined(
    trimmed: &str,
    table_name: &str,
) -> PgResult<Option<ParsedPredicate>> {
    if starts_with_ignore_ascii_case(trimmed, "NOT COALESCE(") {
        let parts = split_top_level_and(trimmed);
        let mut excludes = Vec::with_capacity(parts.len());
        for part in parts {
            let clause = part.trim();
            let inner = unwrap_not_coalesce_false(clause).ok_or_else(|| {
                PgSourceError::InvalidPredicate {
                    table: table_name.to_owned(),
                    reason: "malformed NOT COALESCE((...), FALSE) exclusion predicate".to_owned(),
                }
            })?;
            let pred = RowPredicate::parse(inner).map_err(|_| PgSourceError::InvalidPredicate {
                table: table_name.to_owned(),
                reason: "inner exclusion predicate failed safe AST parser validation".to_owned(),
            })?;
            excludes.push(pred);
        }
        return Ok(Some(ParsedPredicate::ExcludeConjunction(excludes)));
    }

    if !contains_not_coalesce_outside_strings(trimmed) {
        return Ok(None);
    }

    let mut clauses = Vec::new();
    collect_conjunction_clauses(trimmed, table_name, &mut clauses, 0)?;

    let mut includes = Vec::new();
    let mut excludes = Vec::new();

    for raw_clause in clauses {
        let clause = raw_clause.trim();
        if starts_with_ignore_ascii_case(clause, "NOT COALESCE(") {
            let inner = unwrap_not_coalesce_false(clause).ok_or_else(|| {
                PgSourceError::InvalidPredicate {
                    table: table_name.to_owned(),
                    reason: "malformed NOT COALESCE((...), FALSE) exclusion predicate".to_owned(),
                }
            })?;
            let pred = RowPredicate::parse(inner).map_err(|_| PgSourceError::InvalidPredicate {
                table: table_name.to_owned(),
                reason: "inner exclusion predicate failed safe AST parser validation".to_owned(),
            })?;
            excludes.push(pred);
        } else {
            let pred =
                RowPredicate::parse(clause).map_err(|_| PgSourceError::InvalidPredicate {
                    table: table_name.to_owned(),
                    reason: "inclusion predicate failed safe AST parser validation".to_owned(),
                })?;
            includes.push(pred);
        }
    }

    if excludes.is_empty() {
        return Err(PgSourceError::InvalidPredicate {
            table: table_name.to_owned(),
            reason: "malformed NOT COALESCE((...), FALSE) exclusion predicate".to_owned(),
        });
    }

    if includes.is_empty() {
        Ok(Some(ParsedPredicate::ExcludeConjunction(excludes)))
    } else {
        Ok(Some(ParsedPredicate::Combined { includes, excludes }))
    }
}

fn contains_not_coalesce_outside_strings(s: &str) -> bool {
    const NEEDLE: &str = "NOT COALESCE(";
    let bytes = s.as_bytes();
    let mut in_string = false;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if b == b'\'' {
                if bytes.get(i + 1) == Some(&b'\'') {
                    i += 2;
                    continue;
                }
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'\'' {
            in_string = true;
            i += 1;
            continue;
        }
        if s.get(i..i + NEEDLE.len())
            .is_some_and(|slice| slice.eq_ignore_ascii_case(NEEDLE))
        {
            return true;
        }
        i += 1;
    }
    false
}

fn strip_balanced_outer_parens(mut s: &str) -> &str {
    loop {
        let trimmed = s.trim();
        let bytes = trimmed.as_bytes();
        if bytes.len() < 2 || bytes[0] != b'(' || bytes[bytes.len() - 1] != b')' {
            return trimmed;
        }
        let mut depth = 0usize;
        let mut in_string = false;
        let mut wraps_entire = true;
        let mut i = 0usize;
        while i < bytes.len() {
            let b = bytes[i];
            if in_string {
                if b == b'\'' {
                    if bytes.get(i + 1) == Some(&b'\'') {
                        i += 2;
                        continue;
                    }
                    in_string = false;
                }
                i += 1;
                continue;
            }
            match b {
                b'\'' => in_string = true,
                b'(' => depth += 1,
                b')' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 && i + 1 < bytes.len() {
                        wraps_entire = false;
                        break;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        if wraps_entire && depth == 0 && !in_string {
            s = &trimmed[1..trimmed.len() - 1];
        } else {
            return trimmed;
        }
    }
}

fn collect_conjunction_clauses<'a>(
    expr: &'a str,
    table_name: &str,
    out: &mut Vec<&'a str>,
    depth: usize,
) -> PgResult<()> {
    if depth > 16 {
        return Err(PgSourceError::InvalidPredicate {
            table: table_name.to_owned(),
            reason: "predicate conjunction nesting exceeds maximum depth".to_owned(),
        });
    }
    let unwrapped = strip_balanced_outer_parens(expr.trim());
    if !contains_not_coalesce_outside_strings(unwrapped) {
        out.push(unwrapped);
        return Ok(());
    }
    let parts = split_top_level_and(unwrapped);
    if parts.len() == 1 {
        out.push(unwrapped);
        return Ok(());
    }
    for part in parts {
        collect_conjunction_clauses(part, table_name, out, depth + 1)?;
    }
    Ok(())
}

fn starts_with_ignore_ascii_case(haystack: &str, prefix: &str) -> bool {
    haystack
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn unwrap_not_coalesce_false(clause: &str) -> Option<&str> {
    let prefix = "NOT COALESCE(";
    if !starts_with_ignore_ascii_case(clause, prefix) {
        return None;
    }
    let after_prefix = clause.get(prefix.len()..)?.trim();
    let without_outer_close = after_prefix.strip_suffix(')')?.trim();
    // Expect `(<inner>), FALSE` at the top level.
    let comma_idx = find_top_level_comma(without_outer_close)?;
    let left = without_outer_close.get(..comma_idx)?.trim();
    let right = without_outer_close.get(comma_idx + 1..)?.trim();
    if !right.eq_ignore_ascii_case("FALSE") {
        return None;
    }
    let inner = left.strip_prefix('(')?.strip_suffix(')')?.trim();
    if inner.is_empty() {
        return None;
    }
    Some(inner)
}

fn find_top_level_comma(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut depth = 0usize;
    let mut in_string = false;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if b == b'\'' {
                if bytes.get(i + 1) == Some(&b'\'') {
                    i += 2;
                    continue;
                }
                in_string = false;
            }
        } else {
            match b {
                b'\'' => in_string = true,
                b'(' => depth += 1,
                b')' => depth = depth.saturating_sub(1),
                b',' if depth == 0 => return Some(i),
                _ => {}
            }
        }
        i += 1;
    }
    None
}

fn split_top_level_and(s: &str) -> Vec<&str> {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut depth = 0usize;
    let mut in_string = false;
    let mut start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if b == b'\'' {
                if bytes.get(i + 1) == Some(&b'\'') {
                    i += 2;
                    continue;
                }
                in_string = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'\'' => {
                in_string = true;
                i += 1;
            }
            b'(' => {
                depth += 1;
                i += 1;
            }
            b')' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            _ if depth == 0 && matches_keyword_and(s, i) => {
                out.push(&s[start..i]);
                i += 3;
                start = i;
            }
            _ => i += 1,
        }
    }
    out.push(&s[start..]);
    out
}

fn matches_keyword_and(s: &str, idx: usize) -> bool {
    let Some(slice) = s.get(idx..idx + 3) else {
        return false;
    };
    if !slice.eq_ignore_ascii_case("AND") {
        return false;
    }
    let before_ok = idx == 0
        || s.as_bytes()
            .get(idx - 1)
            .is_some_and(u8::is_ascii_whitespace);
    let after_ok = s
        .as_bytes()
        .get(idx + 3)
        .is_some_and(u8::is_ascii_whitespace);
    before_ok && after_ok
}

fn render_expr_sql(expr: &PredicateExpr, table_name: &str) -> PgResult<String> {
    match expr {
        PredicateExpr::Or(lhs, rhs) => {
            let l = render_expr_sql(lhs, table_name)?;
            let r = render_expr_sql(rhs, table_name)?;
            Ok(format!("({l} OR {r})"))
        }
        PredicateExpr::And(lhs, rhs) => {
            let l = render_expr_sql(lhs, table_name)?;
            let r = render_expr_sql(rhs, table_name)?;
            Ok(format!("({l} AND {r})"))
        }
        PredicateExpr::Not(inner) => {
            let i = render_expr_sql(inner, table_name)?;
            Ok(format!("(NOT {i})"))
        }
        PredicateExpr::IsNull { column, negated } => {
            let col = quote_ident(column)?;
            if *negated {
                Ok(format!("{col} IS NOT NULL"))
            } else {
                Ok(format!("{col} IS NULL"))
            }
        }
        PredicateExpr::Compare {
            column,
            op,
            literal,
        } => {
            let col = quote_ident(column)?;
            let op_sql = match op {
                CompareOp::Eq => "=",
                CompareOp::Ne => "<>",
                CompareOp::Lt => "<",
                CompareOp::Le => "<=",
                CompareOp::Gt => ">",
                CompareOp::Ge => ">=",
            };
            let lit = render_literal_sql(literal, table_name)?;
            Ok(format!("{col} {op_sql} {lit}"))
        }
        PredicateExpr::InList {
            column,
            values,
            negated,
        } => {
            let literals = values.values();
            if literals.is_empty() {
                return Err(PgSourceError::InvalidPredicate {
                    table: table_name.to_owned(),
                    reason: "IN / NOT IN predicate list must not be empty".to_owned(),
                });
            }
            let col = quote_ident(column)?;
            let mut rendered = Vec::with_capacity(literals.len());
            for val in literals {
                rendered.push(render_literal_sql(val, table_name)?);
            }
            let kw = if *negated { "NOT IN" } else { "IN" };
            Ok(format!("{col} {kw} ({})", rendered.join(", ")))
        }
        PredicateExpr::Rlike { column, regex } => {
            let col = quote_ident(column)?;
            let pat = quote_literal(table_name, regex.pattern())?;
            Ok(format!("{col} ~ {pat}"))
        }
    }
}

fn render_literal_sql(lit: &Literal, table_name: &str) -> PgResult<String> {
    match lit {
        Literal::String(s) => quote_literal(table_name, s),
        Literal::Int(i) => Ok(i.to_string()),
        Literal::Float(f) => {
            if !f.is_finite() {
                return Err(PgSourceError::InvalidPredicate {
                    table: table_name.to_owned(),
                    reason: "non-finite floating-point literal is not permitted in SQL pushdown"
                        .to_owned(),
                });
            }
            Ok(format!("{f}"))
        }
        Literal::Bool(b) => Ok(if *b {
            "TRUE".to_owned()
        } else {
            "FALSE".to_owned()
        }),
    }
}

#[cfg(test)]
mod tests {
    use unbak_core::{ColumnMeta, Projection};
    use unbak_types::{LogicalType, NativeType};

    use super::*;

    fn sample_table() -> TableMeta {
        TableMeta {
            id: TableId::new("public", "patients"),
            columns: vec![
                ColumnMeta {
                    name: "patient_id".to_owned(),
                    ordinal: 0,
                    native_type: NativeType::new("int4"),
                    logical_type: LogicalType::Int32,
                    nullable: false,
                    is_primary_key: true,
                },
                ColumnMeta {
                    name: "zip_code".to_owned(),
                    ordinal: 1,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "ssn".to_owned(),
                    ordinal: 2,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
                ColumnMeta {
                    name: "notes".to_owned(),
                    ordinal: 3,
                    native_type: NativeType::new("text"),
                    logical_type: LogicalType::Utf8,
                    nullable: true,
                    is_primary_key: false,
                },
            ],
            primary_key: vec!["patient_id".to_owned()],
            foreign_keys: vec![],
            estimated_rows: Some(50),
            estimated_bytes: None,
        }
    }

    #[test]
    fn identifier_quoting_doubles_internal_quotes_and_rejects_bad_idents() {
        assert_eq!(quote_ident("patients").expect("simple"), "\"patients\"");
        assert_eq!(
            quote_ident("weird\"col").expect("embedded quote"),
            "\"weird\"\"col\""
        );
        assert!(quote_ident("").is_err());
        assert!(quote_ident("bad\0ident").is_err());
    }

    #[test]
    fn copy_query_enforces_projection_key_range_and_predicate_pushdown() {
        let table = sample_table();
        let proj =
            Projection::new(vec!["zip_code".to_owned(), "patient_id".to_owned()]).expect("proj");
        let sel = Selection::new(table.id.clone(), proj)
            .with_row_predicate("zip_code IS NOT NULL AND notes RLIKE '^OK'");
        let kr = KeyRangeFilter::new("patient_id", 1, Some(26)).expect("kr");

        let (query, parsed) = build_copy_query_with_ctid(
            &table,
            &sel,
            Some(&kr),
            None,
            false,
            Some("patient_id"),
            None,
        )
        .expect("query");
        assert!(parsed.is_some());
        assert_eq!(query.projected_columns(), &["zip_code", "patient_id"]);
        assert_eq!(
            query.sql(),
            "COPY (SELECT \"zip_code\", \"patient_id\" FROM \"public\".\"patients\" WHERE (\"patient_id\" >= 1 AND \"patient_id\" < 26) AND ((\"zip_code\" IS NOT NULL AND \"notes\" ~ '^OK')) ORDER BY \"patient_id\" ASC) TO STDOUT (FORMAT binary)"
        );
        // Unselected column `ssn` never appears in generated SQL!
        assert!(!query.sql().contains("\"ssn\""));
    }

    #[test]
    fn copy_query_supports_policy_compiler_exclude_when_conjunctions() {
        let table = sample_table();
        let proj = Projection::new(vec!["patient_id".to_owned()]).expect("proj");
        let sel = Selection::new(table.id.clone(), proj).with_row_predicate(
            "NOT COALESCE((patient_id <= 5), FALSE) AND NOT COALESCE((notes RLIKE '^VIP'), FALSE)",
        );

        let (query, parsed) =
            build_copy_query_with_ctid(&table, &sel, None, None, false, None, None).expect("query");
        assert!(matches!(
            parsed,
            Some(ParsedPredicate::ExcludeConjunction(ref list)) if list.len() == 2
        ));
        assert_eq!(
            query.sql(),
            "COPY (SELECT \"patient_id\" FROM \"public\".\"patients\" WHERE (NOT COALESCE((\"patient_id\" <= 5), FALSE) AND NOT COALESCE((\"notes\" ~ '^VIP'), FALSE))) TO STDOUT (FORMAT binary)"
        );
    }

    #[test]
    fn sql_injection_attempts_in_predicates_are_rejected() {
        let table = sample_table();
        let proj = Projection::new(vec!["patient_id".to_owned()]).expect("proj");

        for hostile in [
            "1 = 1; DROP TABLE patients;--",
            "patient_id = 1 UNION SELECT * FROM pg_shadow",
            "unknown_col = 42",
            "NOT COALESCE((patient_id = 1); DROP TABLE x, FALSE)",
            "",
        ] {
            let sel = Selection::new(table.id.clone(), proj.clone()).with_row_predicate(hostile);
            assert!(
                build_copy_query_with_ctid(&table, &sel, None, None, false, None, None).is_err(),
                "hostile predicate must be rejected: {hostile}"
            );
        }
    }

    #[test]
    fn quote_ident_rejects_all_ascii_control_characters() {
        for bad in [
            "bad\0ident",
            "line\nbreak",
            "carriage\rreturn",
            "tab\tcol",
            "esc\x1bcol",
            "del\x7fcol",
        ] {
            assert!(
                matches!(
                    quote_ident(bad),
                    Err(PgSourceError::InvalidIdentifier { .. })
                ),
                "control character in `{bad:?}` must be rejected"
            );
        }
    }

    #[test]
    fn quote_literal_escapes_backslashes_with_pg_escape_string_syntax() {
        assert_eq!(quote_literal("t", "plain").expect("plain"), "'plain'");
        assert_eq!(quote_literal("t", "o'reilly").expect("apos"), "'o''reilly'");
        assert_eq!(quote_literal("t", r"a\b").expect("backslash"), r"E'a\\b'");
        // Classic `standard_conforming_strings = off` injection payload neutralized!
        assert_eq!(
            quote_literal("t", r"foo\' OR 1=1--").expect("escaped quote"),
            r"E'foo\\'' OR 1=1--'"
        );
        assert_eq!(
            quote_literal("t", r"^\d{3}-\d{2}-\d{4}$").expect("regex"),
            r"E'^\\d{3}-\\d{2}-\\d{4}$'"
        );
        assert!(quote_literal("t", "bad\0lit").is_err());
    }

    #[test]
    fn render_expr_sql_rejects_empty_in_list() {
        let expr = PredicateExpr::InList {
            column: "patient_id".to_owned(),
            values: unbak_policy::CompiledInList::new(vec![]),
            negated: false,
        };
        assert!(matches!(
            render_expr_sql(&expr, "public.patients"),
            Err(PgSourceError::InvalidPredicate { .. })
        ));
    }

    #[test]
    fn render_expr_sql_preserves_in_list_order_and_quoting() {
        let table = sample_table();
        let proj =
            Projection::new(vec!["patient_id".to_owned(), "zip_code".to_owned()]).expect("proj");
        let sel = Selection::new(table.id.clone(), proj).with_row_predicate(
            "zip_code IN ('94107', 'o''reilly', '94107') AND patient_id NOT IN (30, 10, 20)",
        );

        let (query, _parsed) =
            build_copy_query_with_ctid(&table, &sel, None, None, false, None, None).expect("query");
        assert_eq!(
            query.sql(),
            "COPY (SELECT \"patient_id\", \"zip_code\" FROM \"public\".\"patients\" WHERE ((\"zip_code\" IN ('94107', 'o''reilly', '94107') AND \"patient_id\" NOT IN (30, 10, 20)))) TO STDOUT (FORMAT binary)"
        );
    }

    #[test]
    fn key_range_filter_covers_open_ended_sql_and_all_integer_and_error_cases() {
        use std::sync::Arc;

        use arrow_array::StringArray;
        use arrow_schema::{Field, Schema};

        // Invalid bounds: end <= start.
        assert!(matches!(
            KeyRangeFilter::new("id", 10, Some(10)),
            Err(PgSourceError::InvalidPartition { .. })
        ));
        assert!(matches!(
            KeyRangeFilter::new("id", 10, Some(5)),
            Err(PgSourceError::InvalidPartition { .. })
        ));

        // Open-ended range SQL (`end_exclusive == None`).
        let open = KeyRangeFilter::new("id", 5, None).expect("open");
        assert_eq!(open.to_postgres_sql().expect("sql"), "(\"id\" >= 5)");

        // Evaluate mask on Int16, Int32, Int64, missing column, and non-integer column.
        let i16_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int16, true)]));
        let i16_batch = RecordBatch::try_new(
            i16_schema,
            vec![Arc::new(Int16Array::from(vec![
                Some(4),
                Some(5),
                None,
                Some(10),
            ]))],
        )
        .expect("i16 batch");
        let bounded = KeyRangeFilter::new("id", 5, Some(10)).expect("bounded");
        let mask16 = bounded.evaluate_mask(&i16_batch).expect("mask16");
        assert_eq!(mask16, BooleanArray::from(vec![false, true, false, false]));

        let i64_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, true)]));
        let i64_batch = RecordBatch::try_new(
            i64_schema,
            vec![Arc::new(Int64Array::from(vec![
                Some(5),
                Some(9),
                Some(10),
                None,
            ]))],
        )
        .expect("i64 batch");
        let mask64 = bounded.evaluate_mask(&i64_batch).expect("mask64");
        assert_eq!(mask64, BooleanArray::from(vec![true, true, false, false]));

        let missing_kr = KeyRangeFilter::new("missing", 0, Some(10)).expect("missing");
        assert!(matches!(
            missing_kr.evaluate_mask(&i64_batch),
            Err(PgSourceError::InvalidPartition { .. })
        ));

        let str_schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Utf8, false)]));
        let str_batch =
            RecordBatch::try_new(str_schema, vec![Arc::new(StringArray::from(vec!["a"]))])
                .expect("str batch");
        assert!(matches!(
            bounded.evaluate_mask(&str_batch),
            Err(PgSourceError::InvalidPartition { .. })
        ));
    }

    #[test]
    fn query_builder_ast_rendering_and_predicate_evaluation_cover_all_operators_and_errors() {
        use std::sync::Arc;

        use arrow_schema::{Field, Schema};

        let table = sample_table();
        let proj = Projection::new(vec!["patient_id".to_owned()]).expect("proj");

        // Unknown projected column, unknown key_range column, unknown order_by column.
        let bad_proj = Selection::new(
            table.id.clone(),
            Projection::new(vec!["nonexistent".to_owned()]).expect("proj"),
        );
        assert!(matches!(
            build_copy_query_with_ctid(&table, &bad_proj, None, None, false, None, None),
            Err(PgSourceError::Core(CoreError::UnknownColumn { .. }))
        ));

        let good_sel = Selection::new(table.id.clone(), proj.clone());
        let bad_kr = KeyRangeFilter::new("nonexistent", 1, Some(10)).expect("kr");
        assert!(matches!(
            build_copy_query_with_ctid(&table, &good_sel, Some(&bad_kr), None, false, None, None),
            Err(PgSourceError::Core(CoreError::UnknownColumn { .. }))
        ));
        assert!(matches!(
            build_copy_query_with_ctid(
                &table,
                &good_sel,
                None,
                None,
                false,
                Some("nonexistent"),
                None
            ),
            Err(PgSourceError::Core(CoreError::UnknownColumn { .. }))
        ));

        // CopyQuery::table() accessor + all CompareOp, OR, NOT, IS NULL, IN, NOT IN, Bool/Float/String literals.
        let complex_pred = "(patient_id = 1 OR patient_id != 2 OR patient_id < 3 OR patient_id > 4 OR patient_id >= 5) AND NOT (zip_code IS NULL) AND zip_code IN ('10001', '10002') AND notes NOT IN ('a', 'b')";
        let complex_sel =
            Selection::new(table.id.clone(), proj.clone()).with_row_predicate(complex_pred);
        let (query, parsed) =
            build_copy_query_with_ctid(&table, &complex_sel, None, None, false, None, Some(10))
                .expect("complex query");
        assert_eq!(query.table(), &table.id);
        assert!(query.sql().contains("\"patient_id\" = 1"));
        assert!(query.sql().contains("\"patient_id\" <> 2"));
        assert!(query.sql().contains("\"patient_id\" < 3"));
        assert!(query.sql().contains("\"patient_id\" > 4"));
        assert!(query.sql().contains("\"patient_id\" >= 5"));
        assert!(query.sql().contains("OR"));
        assert!(query.sql().contains("(NOT "));
        assert!(query.sql().contains("\"zip_code\" IS NULL"));
        assert!(query.sql().contains("\"zip_code\" IN ('10001', '10002')"));
        assert!(query.sql().contains("\"notes\" NOT IN ('a', 'b')"));

        // Direct Literal rendering for Float (finite + NaN/Inf error) and Bool (TRUE/FALSE).
        assert_eq!(
            render_literal_sql(&Literal::Float(3.5), "t").expect("float"),
            "3.5"
        );
        assert!(render_literal_sql(&Literal::Float(f64::NAN), "t").is_err());
        assert!(render_literal_sql(&Literal::Float(f64::INFINITY), "t").is_err());
        assert_eq!(
            render_literal_sql(&Literal::Bool(true), "t").expect("true"),
            "TRUE"
        );
        assert_eq!(
            render_literal_sql(&Literal::Bool(false), "t").expect("false"),
            "FALSE"
        );

        // ParsedPredicate::evaluate_mask errors when referenced column is missing from batch.
        let empty_cols_batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new(
                "other",
                DataType::Int32,
                false,
            )])),
            vec![Arc::new(Int32Array::from(vec![1]))],
        )
        .expect("other batch");
        assert!(
            parsed
                .expect("parsed")
                .evaluate_mask(&empty_cols_batch, &table.id)
                .is_err()
        );

        // ExcludeConjunction edge cases: escaped quotes inside strings, malformed wrappers, missing column eval.
        let escaped_excl = ParsedPredicate::parse(
            "NOT COALESCE((notes = 'o''brien'), FALSE) AND NOT COALESCE((zip_code = '1''2'), FALSE)",
            &table,
        )
        .expect("escaped excl");
        assert!(escaped_excl.to_postgres_sql(&table.id).is_ok());
        assert!(
            escaped_excl
                .evaluate_mask(&empty_cols_batch, &table.id)
                .is_err()
        );

        for bad_excl in [
            "NOT COALESCE((patient_id = 1), FALSE) AND patient_id = 2",
            "NOT COALESCE((patient_id = 1), TRUE)",
            "NOT COALESCE((), FALSE)",
            "NOT COALESCE((patient_id = 1))",
            "NOT COALESCE((patient_id = ), FALSE)",
        ] {
            assert!(
                ParsedPredicate::parse(bad_excl, &table).is_err(),
                "expected malformed exclusion to fail: {bad_excl}"
            );
        }

        // Direct check of matches_keyword_and near end of string.
        assert!(!matches_keyword_and("AN", 0));
    }

    #[test]
    fn bound_parsed_predicate_matches_unbound_across_batches_and_errors() {
        use std::sync::Arc;

        use arrow_schema::Field;

        let table = sample_table();
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int32, false),
            Field::new("zip_code", DataType::Utf8, true),
            Field::new("notes", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![1, 2, 3, 4])),
                Arc::new(arrow_array::StringArray::from(vec![
                    Some("10001"),
                    Some("94107"),
                    None,
                    Some("10001"),
                ])),
                Arc::new(arrow_array::StringArray::from(vec![
                    Some("ok"),
                    Some("drop"),
                    Some("ok"),
                    None,
                ])),
            ],
        )
        .expect("batch");

        let include =
            ParsedPredicate::parse("patient_id >= 2 AND zip_code = '10001'", &table).expect("inc");
        let bound_include = include.bind(schema.as_ref(), &table.id).expect("bind inc");
        assert_eq!(
            bound_include
                .evaluate_mask(&batch, &table.id)
                .expect("bound mask"),
            include
                .evaluate_mask(&batch, &table.id)
                .expect("unbound mask")
        );

        let excl = ParsedPredicate::parse(
            "NOT COALESCE((notes = 'drop'), FALSE) AND NOT COALESCE((patient_id = 1), FALSE)",
            &table,
        )
        .expect("excl");
        let bound_excl = excl.bind(schema.as_ref(), &table.id).expect("bind excl");
        assert_eq!(
            bound_excl
                .evaluate_mask(&batch, &table.id)
                .expect("bound excl mask"),
            excl.evaluate_mask(&batch, &table.id)
                .expect("unbound excl mask")
        );

        let missing_schema = Schema::new(vec![Field::new("other", DataType::Int32, false)]);
        assert!(include.bind(&missing_schema, &table.id).is_err());
        assert!(excl.bind(&missing_schema, &table.id).is_err());
    }

    #[test]
    fn evaluate_mask_error_messages_and_empty_edge_cases() {
        use std::sync::Arc;

        use arrow_schema::Field;

        let table = sample_table();
        let table_name = table.id.to_string();
        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int32, false),
            Field::new("notes", DataType::Utf8, true),
        ]));
        let mismatched_batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new(
                "other",
                DataType::Boolean,
                false,
            )])),
            vec![Arc::new(BooleanArray::from(vec![true]))],
        )
        .expect("mismatched batch");

        let include = ParsedPredicate::parse("patient_id >= 2", &table).expect("inc");
        let bound_include = include.bind(schema.as_ref(), &table.id).expect("bind inc");
        let excl =
            ParsedPredicate::parse("NOT COALESCE((notes = 'drop'), FALSE)", &table).expect("excl");
        let bound_excl = excl.bind(schema.as_ref(), &table.id).expect("bind excl");

        for err in [
            include
                .evaluate_mask(&mismatched_batch, &table.id)
                .expect_err("unbound include error"),
            bound_include
                .evaluate_mask(&mismatched_batch, &table.id)
                .expect_err("bound include error"),
        ] {
            assert!(
                matches!(
                    err,
                    PgSourceError::InvalidPredicate { ref table, ref reason }
                        if table == &table_name
                            && reason == "predicate evaluation failed on Arrow batch"
                ),
                "unexpected include error: {err:?}"
            );
        }

        for err in [
            excl.evaluate_mask(&mismatched_batch, &table.id)
                .expect_err("unbound excl error"),
            bound_excl
                .evaluate_mask(&mismatched_batch, &table.id)
                .expect_err("bound excl error"),
        ] {
            assert!(
                matches!(
                    err,
                    PgSourceError::InvalidPredicate { ref table, ref reason }
                        if table == &table_name
                            && reason == "exclude predicate evaluation failed on Arrow batch"
                ),
                "unexpected exclude error: {err:?}"
            );
        }

        let empty_batch = RecordBatch::new_empty(Arc::clone(&schema));
        let empty_expected = BooleanArray::from(Vec::<bool>::new());
        assert_eq!(
            excl.evaluate_mask(&empty_batch, &table.id)
                .expect("unbound empty batch"),
            empty_expected
        );
        assert_eq!(
            bound_excl
                .evaluate_mask(&empty_batch, &table.id)
                .expect("bound empty batch"),
            empty_expected
        );

        let non_empty_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![1, 2])),
                Arc::new(arrow_array::StringArray::from(vec![Some("a"), Some("b")])),
            ],
        )
        .expect("non-empty batch");
        let all_true = BooleanArray::from(vec![true, true]);
        let empty_excl = ParsedPredicate::ExcludeConjunction(Vec::new());
        let bound_empty_excl = BoundParsedPredicate::ExcludeConjunction(Vec::new());
        assert_eq!(
            empty_excl
                .evaluate_mask(&non_empty_batch, &table.id)
                .expect("unbound empty excl"),
            all_true
        );
        assert_eq!(
            bound_empty_excl
                .evaluate_mask(&non_empty_batch, &table.id)
                .expect("bound empty excl"),
            all_true
        );
    }

    #[test]
    fn build_copy_query_with_ctid_prioritizes_ctid_ordering_over_pk_order_by() {
        let table = sample_table();
        let sel = Selection::new(
            table.id.clone(),
            Projection::new(vec!["patient_id".to_owned(), "zip_code".to_owned()]).expect("proj"),
        );
        let ctid = CtidFilter::new(3, 17).expect("ctid");
        let (q, _) = build_copy_query_with_ctid(
            &table,
            &sel,
            None,
            Some(&ctid),
            true,
            Some("patient_id"),
            None,
        )
        .expect("query");
        assert!(
            q.sql()
                .contains(r#"SELECT "patient_id", "zip_code", ctid FROM"#),
            "expected ctid selected: {}",
            q.sql()
        );
        assert!(
            q.sql().contains("WHERE (ctid > '(3,17)'::tid)"),
            "expected ctid predicate: {}",
            q.sql()
        );
        assert!(
            q.sql().contains("ORDER BY ctid ASC")
                && !q.sql().contains(r#"ORDER BY "patient_id" ASC"#),
            "expected ORDER BY ctid ASC to take precedence over order_by: {}",
            q.sql()
        );
    }

    #[test]
    fn combined_where_filter_exclude_when_and_watermark_pushdown_and_null_semantics() {
        use arrow_array::StringArray;
        use arrow_schema::Field;
        use std::sync::Arc;

        let table = sample_table();
        let proj = Projection::new(vec![
            "patient_id".to_owned(),
            "zip_code".to_owned(),
            "notes".to_owned(),
        ])
        .expect("proj");

        let raw = "((zip_code = '10001' OR zip_code = '94105') AND NOT COALESCE((notes = 'drop'), FALSE)) AND (patient_id > 1)";
        let sel = Selection::new(table.id.clone(), proj).with_row_predicate(raw);
        let (query, parsed) =
            build_copy_query_with_ctid(&table, &sel, None, None, false, None, None)
                .expect("combined copy query");

        let parsed = parsed.expect("parsed predicate");
        assert!(matches!(
            parsed,
            ParsedPredicate::Combined { ref includes, ref excludes }
                if includes.len() == 2 && excludes.len() == 1
        ));

        let sql = query.sql();
        assert!(
            sql.contains(r#"(("zip_code" = '10001') OR ("zip_code" = '94105'))"#)
                || sql.contains(r#"("zip_code" = '10001' OR "zip_code" = '94105')"#),
            "missing rendered where_filter in SQL: {sql}"
        );
        assert!(
            sql.contains(r#"("patient_id" > 1)"#),
            "missing rendered watermark in SQL: {sql}"
        );
        assert!(
            sql.contains(r#"NOT COALESCE(("notes" = 'drop'), FALSE)"#),
            "missing rendered ExcludeWhen in SQL: {sql}"
        );

        let schema = Arc::new(Schema::new(vec![
            Field::new("patient_id", DataType::Int64, false),
            Field::new("zip_code", DataType::Utf8, true),
            Field::new("notes", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![2, 2, 2, 1])),
                Arc::new(StringArray::from(vec![
                    Some("10001"),
                    None,
                    Some("10001"),
                    Some("10001"),
                ])),
                Arc::new(StringArray::from(vec![
                    None,
                    Some("ok"),
                    Some("drop"),
                    Some("ok"),
                ])),
            ],
        )
        .expect("batch");

        let expected = BooleanArray::from(vec![true, false, false, false]);
        assert_eq!(
            parsed.evaluate_mask(&batch, &table.id).expect("eval"),
            expected
        );
        let bound = parsed.bind(schema.as_ref(), &table.id).expect("bind");
        assert_eq!(
            bound.evaluate_mask(&batch, &table.id).expect("bound eval"),
            expected
        );

        for hostile in [
            "zip_code = '10001' OR NOT COALESCE((notes = 'drop'), FALSE)",
            "(zip_code = '10001'; DROP TABLE patients) AND NOT COALESCE((notes = 'drop'), FALSE)",
            "(zip_code = '10001') AND NOT COALESCE((notes = 'drop'), TRUE)",
        ] {
            assert!(
                ParsedPredicate::parse(hostile, &table).is_err(),
                "expected hostile combined predicate to fail: {hostile}"
            );
        }
    }
}
