//! Canonical oracle JSON loader and lossless Arrow IPC fixture builder.
//!
//! Loads the deterministic P0 oracle JSON files committed under `testdata/factory/oracle/`
//! into Apache Arrow [`RecordBatch`]es whose schemas match [`MssqlTypeMapper`], and provides
//! lossless Arrow IPC stream and file serialization/deserialization helpers for downstream
//! decoder, de-identification, and sink tests.

use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use arrow_array::builder::{
    BinaryBuilder, BooleanBuilder, Date32Builder, Decimal128Builder, FixedSizeBinaryBuilder,
    Float32Builder, Float64Builder, Int8Builder, Int16Builder, Int32Builder, Int64Builder,
    LargeBinaryBuilder, LargeStringBuilder, StringBuilder, Time64NanosecondBuilder,
    TimestampMicrosecondBuilder, TimestampNanosecondBuilder, UInt8Builder,
};
use arrow_array::{ArrayRef, RecordBatch};
use arrow_ipc::reader::{FileReader, StreamReader};
use arrow_ipc::writer::{FileWriter, StreamWriter};
use arrow_schema::{Field, Schema, SchemaRef};
use serde::Deserialize;
use serde_json::{Map, Value};
use unbak_types::{LogicalType, MssqlTypeMapper, NativeType, TypeMapper};

use crate::error::{Result, TestkitError};

/// Supported `format_version` for canonical oracle JSON files.
pub const ORACLE_FORMAT_VERSION: u32 = 1;

const MICROS_PER_SEC: i64 = 1_000_000;
const NANOS_PER_SEC: i64 = 1_000_000_000;
const SECS_PER_DAY: i64 = 86_400;
const MICROS_PER_DAY: i64 = SECS_PER_DAY * MICROS_PER_SEC;
const NANOS_PER_DAY: i64 = SECS_PER_DAY * NANOS_PER_SEC;

/// Column descriptor in a canonical oracle JSON file.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct OracleColumnSpec {
    /// Column name as declared in the SQL Server table.
    pub name: String,
    /// SQL Server native type declaration (for example `"DECIMAL(18,4)"`, `"UNIQUEIDENTIFIER"`).
    pub sql_type: String,
    /// Whether the SQL Server column permits `NULL`.
    pub nullable: bool,
    /// Canonical JSON encoding tag emitted by `testdata/factory/generate.py`.
    pub encoding: String,
}

/// Top-level metadata from a canonical oracle JSON file (excluding raw row data).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OracleMetadata {
    /// Oracle document schema version.
    pub format_version: u32,
    /// Restored SQL Server database name (for example `"unbak_p0_oracle"`).
    pub database: String,
    /// Backup filename from which the oracle database was restored.
    pub source_backup: String,
    /// SQL Server schema name (for example `"dbo"`).
    pub schema: String,
    /// SQL Server table name (for example `"p0_types_matrix"`).
    pub table: String,
    /// Deterministic primary-key ordering columns.
    pub order_by: Vec<String>,
    /// Declared row count.
    pub row_count: usize,
    /// Column specifications in ordinal order.
    pub columns: Vec<OracleColumnSpec>,
}

/// A loaded canonical oracle table paired with its Arrow [`RecordBatch`] and [`LogicalType`]s.
#[derive(Debug, Clone)]
pub struct OracleTable {
    metadata: OracleMetadata,
    logical_types: Vec<LogicalType>,
    batch: RecordBatch,
}

impl OracleTable {
    /// Oracle metadata (table name, column specs, row count, ordering).
    pub fn metadata(&self) -> &OracleMetadata {
        &self.metadata
    }

    /// Canonical [`LogicalType`] for each column in ordinal order.
    pub fn logical_types(&self) -> &[LogicalType] {
        &self.logical_types
    }

    /// Borrow the canonical Arrow [`RecordBatch`].
    pub fn batch(&self) -> &RecordBatch {
        &self.batch
    }

    /// Consume this table and return the underlying Arrow [`RecordBatch`].
    pub fn into_batch(self) -> RecordBatch {
        self.batch
    }

    /// Arrow schema of this oracle table.
    pub fn schema(&self) -> SchemaRef {
        self.batch.schema()
    }

    /// Number of rows in the oracle table.
    pub fn row_count(&self) -> usize {
        self.batch.num_rows()
    }

    /// Number of columns in the oracle table.
    pub fn num_columns(&self) -> usize {
        self.batch.num_columns()
    }
}

#[derive(Debug, Deserialize)]
struct OracleDocument {
    format_version: u32,
    database: String,
    source_backup: String,
    schema: String,
    table: String,
    order_by: Vec<String>,
    row_count: usize,
    columns: Vec<OracleColumnSpec>,
    rows: Vec<Map<String, Value>>,
}

/// Resolve the committed workspace oracle directory (`testdata/factory/oracle`).
pub fn workspace_oracle_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("testdata")
        .join("factory")
        .join("oracle")
}

/// Path to the committed `p0_types_matrix.oracle.json` fixture.
pub fn p0_types_matrix_oracle_path() -> PathBuf {
    workspace_oracle_dir().join("p0_types_matrix.oracle.json")
}

/// Path to the committed `p0_synthetic_patients.oracle.json` fixture.
pub fn p0_synthetic_patients_oracle_path() -> PathBuf {
    workspace_oracle_dir().join("p0_synthetic_patients.oracle.json")
}

/// Path to the committed `canaries.json` fixture.
pub fn p0_canaries_path() -> PathBuf {
    workspace_oracle_dir().join("canaries.json")
}

/// Load the committed `dbo.p0_types_matrix` oracle table (30 rows × 24 columns).
///
/// # Errors
/// Returns [`TestkitError`] if the fixture cannot be read, parsed, or mapped to Arrow.
pub fn load_p0_types_matrix() -> Result<OracleTable> {
    load_oracle_file(p0_types_matrix_oracle_path())
}

/// Load the committed `dbo.p0_synthetic_patients` oracle table (50 rows × 11 columns).
///
/// # Errors
/// Returns [`TestkitError`] if the fixture cannot be read, parsed, or mapped to Arrow.
pub fn load_p0_synthetic_patients() -> Result<OracleTable> {
    load_oracle_file(p0_synthetic_patients_oracle_path())
}

/// Load a canonical oracle JSON file from disk into an [`OracleTable`].
///
/// # Errors
/// Returns [`TestkitError`] on I/O, JSON, type-mapping, or typed cell parsing failure.
pub fn load_oracle_file(path: impl AsRef<Path>) -> Result<OracleTable> {
    let path_ref = path.as_ref();
    let json = fs::read_to_string(path_ref).map_err(|source| TestkitError::Io {
        path: path_ref.to_path_buf(),
        source,
    })?;
    load_oracle_json(&json)
}

/// Parse a canonical oracle JSON string into an [`OracleTable`].
///
/// Every column's SQL type is mapped through [`MssqlTypeMapper`] and converted into an Arrow
/// [`Field`] via [`LogicalType::to_arrow_field`], preserving semantic metadata such as
/// `unbak.logical_type = "uuid"`.
///
/// # Errors
/// Returns [`TestkitError`] if the document version, schema, row count, or any cell is invalid.
pub fn load_oracle_json(json: &str) -> Result<OracleTable> {
    let doc: OracleDocument = serde_json::from_str(json).map_err(|source| TestkitError::Json {
        context: "oracle JSON document".to_owned(),
        source,
    })?;

    if doc.format_version != ORACLE_FORMAT_VERSION {
        return Err(TestkitError::UnsupportedFormatVersion {
            context: format!("{}.{}", doc.schema, doc.table),
            expected: ORACLE_FORMAT_VERSION,
            actual: doc.format_version,
        });
    }

    if doc.row_count != doc.rows.len() {
        return Err(TestkitError::CountMismatch {
            context: format!("{}.{}", doc.schema, doc.table),
            declared: doc.row_count,
            actual: doc.rows.len(),
        });
    }

    if doc.columns.is_empty() {
        return Err(TestkitError::InvalidFixture {
            context: format!("{}.{}", doc.schema, doc.table),
            reason: "oracle table declares zero columns".to_owned(),
        });
    }

    let mapper = MssqlTypeMapper;
    let mut fields: Vec<Field> = Vec::with_capacity(doc.columns.len());
    let mut logical_types: Vec<LogicalType> = Vec::with_capacity(doc.columns.len());

    for col in &doc.columns {
        let native = parse_mssql_native_type(&col.sql_type, col.nullable)?;
        let logical = mapper
            .to_logical(&native)
            .map_err(|source| TestkitError::TypeMapping {
                column: col.name.clone(),
                sql_type: col.sql_type.clone(),
                source,
            })?;
        let field = logical
            .to_arrow_field(&col.name, col.nullable)
            .map_err(|source| TestkitError::TypeMapping {
                column: col.name.clone(),
                sql_type: col.sql_type.clone(),
                source,
            })?;
        fields.push(field);
        logical_types.push(logical);
    }

    let schema = Arc::new(Schema::new(fields));
    let mut arrays: Vec<ArrayRef> = Vec::with_capacity(doc.columns.len());
    for (col_spec, logical) in doc.columns.iter().zip(logical_types.iter()) {
        let array = build_column_array(col_spec, logical, &doc.rows)?;
        arrays.push(array);
    }

    let batch = RecordBatch::try_new(schema, arrays).map_err(|source| TestkitError::Arrow {
        context: format!("constructing RecordBatch for {}.{}", doc.schema, doc.table),
        source,
    })?;

    let metadata = OracleMetadata {
        format_version: doc.format_version,
        database: doc.database,
        source_backup: doc.source_backup,
        schema: doc.schema,
        table: doc.table,
        order_by: doc.order_by,
        row_count: doc.row_count,
        columns: doc.columns,
    };

    Ok(OracleTable {
        metadata,
        logical_types,
        batch,
    })
}

/// Parse a SQL Server type specification string (for example `"DECIMAL(18,4)"`,
/// `"NVARCHAR(100)"`, `"TIME(7)"`, `"BINARY(16)"`) into a [`NativeType`] suitable for
/// [`MssqlTypeMapper::to_logical`].
///
/// # Errors
/// Returns [`TestkitError::InvalidFixture`] if the type syntax or numeric parameters are
/// malformed.
pub fn parse_mssql_native_type(sql_type: &str, nullable: bool) -> Result<NativeType> {
    let trimmed = sql_type.trim();
    if trimmed.is_empty() {
        return Err(TestkitError::InvalidFixture {
            context: "sql_type".to_owned(),
            reason: "SQL type specification is empty".to_owned(),
        });
    }

    let Some((base_raw, after_open)) = trimmed.split_once('(') else {
        if trimmed.contains(')') {
            return Err(TestkitError::InvalidFixture {
                context: format!("sql_type `{trimmed}`"),
                reason: "unmatched closing parenthesis".to_owned(),
            });
        }
        return Ok(NativeType::new(trimmed).with_nullable(nullable));
    };

    let Some(args_raw) = after_open.strip_suffix(')') else {
        return Err(TestkitError::InvalidFixture {
            context: format!("sql_type `{trimmed}`"),
            reason: "missing closing parenthesis".to_owned(),
        });
    };

    let base = base_raw.trim();
    if base.is_empty() {
        return Err(TestkitError::InvalidFixture {
            context: format!("sql_type `{trimmed}`"),
            reason: "missing base type name before parenthesis".to_owned(),
        });
    }

    let args_str = args_raw.trim();
    if args_str.is_empty() {
        return Err(TestkitError::InvalidFixture {
            context: format!("sql_type `{trimmed}`"),
            reason: "empty parameter list inside parentheses".to_owned(),
        });
    }

    let args: Vec<&str> = args_str.split(',').map(str::trim).collect();
    let lower_base = base.to_ascii_lowercase();
    let mut native = NativeType::new(base).with_nullable(nullable);

    match lower_base.as_str() {
        "decimal" | "numeric" => match args.as_slice() {
            [p_str] => {
                let precision = p_str
                    .parse::<u8>()
                    .map_err(|_| TestkitError::InvalidFixture {
                        context: format!("sql_type `{trimmed}`"),
                        reason: "invalid decimal precision".to_owned(),
                    })?;
                native.precision = Some(precision);
            }
            [p_str, s_str] => {
                let precision = p_str
                    .parse::<u8>()
                    .map_err(|_| TestkitError::InvalidFixture {
                        context: format!("sql_type `{trimmed}`"),
                        reason: "invalid decimal precision".to_owned(),
                    })?;
                let scale = s_str
                    .parse::<i8>()
                    .map_err(|_| TestkitError::InvalidFixture {
                        context: format!("sql_type `{trimmed}`"),
                        reason: "invalid decimal scale".to_owned(),
                    })?;
                native = native.with_precision_scale(precision, scale);
            }
            _ => {
                return Err(TestkitError::InvalidFixture {
                    context: format!("sql_type `{trimmed}`"),
                    reason: "decimal/numeric accepts 1 or 2 parameters".to_owned(),
                });
            }
        },
        "char" | "varchar" | "nchar" | "nvarchar" | "binary" | "varbinary" => match args.as_slice()
        {
            [len_str] if len_str.eq_ignore_ascii_case("max") => {
                native = native.with_max_length(-1);
            }
            [len_str] => {
                let len = len_str
                    .parse::<i32>()
                    .map_err(|_| TestkitError::InvalidFixture {
                        context: format!("sql_type `{trimmed}`"),
                        reason: "invalid column max_length".to_owned(),
                    })?;
                native = native.with_max_length(len);
            }
            _ => {
                return Err(TestkitError::InvalidFixture {
                    context: format!("sql_type `{trimmed}`"),
                    reason: "string/binary type accepts exactly 1 length parameter".to_owned(),
                });
            }
        },
        "time" | "datetime2" | "datetimeoffset" => match args.as_slice() {
            [scale_str] => {
                let scale = scale_str
                    .parse::<i8>()
                    .map_err(|_| TestkitError::InvalidFixture {
                        context: format!("sql_type `{trimmed}`"),
                        reason: "invalid temporal scale".to_owned(),
                    })?;
                native = native.with_scale(scale);
            }
            _ => {
                return Err(TestkitError::InvalidFixture {
                    context: format!("sql_type `{trimmed}`"),
                    reason: "temporal type accepts exactly 1 scale parameter".to_owned(),
                });
            }
        },
        "float" => match args.as_slice() {
            [p_str] => {
                let precision = p_str
                    .parse::<u8>()
                    .map_err(|_| TestkitError::InvalidFixture {
                        context: format!("sql_type `{trimmed}`"),
                        reason: "invalid float precision".to_owned(),
                    })?;
                native.precision = Some(precision);
            }
            _ => {
                return Err(TestkitError::InvalidFixture {
                    context: format!("sql_type `{trimmed}`"),
                    reason: "float accepts at most 1 precision parameter".to_owned(),
                });
            }
        },
        _ => {
            return Err(TestkitError::InvalidFixture {
                context: format!("sql_type `{trimmed}`"),
                reason: "unexpected parameter list for SQL type".to_owned(),
            });
        }
    }

    Ok(native)
}

/// Serialize one or more [`RecordBatch`]es to an Arrow IPC stream byte buffer.
///
/// # Errors
/// Returns [`TestkitError::Arrow`] if IPC encoding fails.
pub fn batches_to_ipc_stream(schema: &SchemaRef, batches: &[RecordBatch]) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    let mut writer =
        StreamWriter::try_new(&mut buf, schema.as_ref()).map_err(|source| TestkitError::Arrow {
            context: "creating Arrow IPC StreamWriter".to_owned(),
            source,
        })?;
    for batch in batches {
        writer.write(batch).map_err(|source| TestkitError::Arrow {
            context: "writing batch to Arrow IPC stream".to_owned(),
            source,
        })?;
    }
    writer.finish().map_err(|source| TestkitError::Arrow {
        context: "finishing Arrow IPC stream".to_owned(),
        source,
    })?;
    drop(writer);
    Ok(buf)
}

/// Deserialize an Arrow IPC stream byte buffer into [`RecordBatch`]es.
///
/// # Errors
/// Returns [`TestkitError::Arrow`] if IPC decoding fails.
pub fn batches_from_ipc_stream(bytes: &[u8]) -> Result<Vec<RecordBatch>> {
    let reader =
        StreamReader::try_new(Cursor::new(bytes), None).map_err(|source| TestkitError::Arrow {
            context: "opening Arrow IPC StreamReader".to_owned(),
            source,
        })?;
    let mut batches = Vec::new();
    for item in reader {
        let batch = item.map_err(|source| TestkitError::Arrow {
            context: "reading batch from Arrow IPC stream".to_owned(),
            source,
        })?;
        batches.push(batch);
    }
    Ok(batches)
}

/// Serialize a single [`RecordBatch`] to an Arrow IPC stream byte buffer.
///
/// # Errors
/// Returns [`TestkitError::Arrow`] if IPC encoding fails.
pub fn batch_to_ipc_stream(batch: &RecordBatch) -> Result<Vec<u8>> {
    batches_to_ipc_stream(&batch.schema(), std::slice::from_ref(batch))
}

/// Deserialize a single [`RecordBatch`] from an Arrow IPC stream byte buffer.
///
/// If the stream carries a schema with zero batches, returns an empty `RecordBatch` with that
/// schema. If the stream contains more than one batch, returns [`TestkitError::InvalidFixture`].
///
/// # Errors
/// Returns [`TestkitError`] if decoding fails or multiple batches are present.
pub fn batch_from_ipc_stream(bytes: &[u8]) -> Result<RecordBatch> {
    let reader =
        StreamReader::try_new(Cursor::new(bytes), None).map_err(|source| TestkitError::Arrow {
            context: "opening Arrow IPC StreamReader".to_owned(),
            source,
        })?;
    let schema = reader.schema();
    let mut batches = Vec::new();
    for item in reader {
        batches.push(item.map_err(|source| TestkitError::Arrow {
            context: "reading batch from Arrow IPC stream".to_owned(),
            source,
        })?);
    }
    extract_single_batch(schema, batches, "Arrow IPC stream")
}

/// Serialize one or more [`RecordBatch`]es to an Arrow IPC file (random-access footer) buffer.
///
/// # Errors
/// Returns [`TestkitError::Arrow`] if IPC file encoding fails.
pub fn batches_to_ipc_file(schema: &SchemaRef, batches: &[RecordBatch]) -> Result<Vec<u8>> {
    let mut buf = Vec::new();
    let mut writer =
        FileWriter::try_new(&mut buf, schema.as_ref()).map_err(|source| TestkitError::Arrow {
            context: "creating Arrow IPC FileWriter".to_owned(),
            source,
        })?;
    for batch in batches {
        writer.write(batch).map_err(|source| TestkitError::Arrow {
            context: "writing batch to Arrow IPC file".to_owned(),
            source,
        })?;
    }
    writer.finish().map_err(|source| TestkitError::Arrow {
        context: "finishing Arrow IPC file".to_owned(),
        source,
    })?;
    drop(writer);
    Ok(buf)
}

/// Deserialize an Arrow IPC file byte buffer into [`RecordBatch`]es.
///
/// # Errors
/// Returns [`TestkitError::Arrow`] if IPC file decoding fails.
pub fn batches_from_ipc_file(bytes: &[u8]) -> Result<Vec<RecordBatch>> {
    let reader =
        FileReader::try_new(Cursor::new(bytes), None).map_err(|source| TestkitError::Arrow {
            context: "opening Arrow IPC FileReader".to_owned(),
            source,
        })?;
    let mut batches = Vec::new();
    for item in reader {
        let batch = item.map_err(|source| TestkitError::Arrow {
            context: "reading batch from Arrow IPC file".to_owned(),
            source,
        })?;
        batches.push(batch);
    }
    Ok(batches)
}

/// Serialize a single [`RecordBatch`] to an Arrow IPC file byte buffer.
///
/// # Errors
/// Returns [`TestkitError::Arrow`] if IPC file encoding fails.
pub fn batch_to_ipc_file(batch: &RecordBatch) -> Result<Vec<u8>> {
    batches_to_ipc_file(&batch.schema(), std::slice::from_ref(batch))
}

/// Deserialize a single [`RecordBatch`] from an Arrow IPC file byte buffer.
///
/// If the file carries a schema with zero batches, returns an empty `RecordBatch` with that
/// schema. If the file contains more than one batch, returns [`TestkitError::InvalidFixture`].
///
/// # Errors
/// Returns [`TestkitError`] if decoding fails or multiple batches are present.
pub fn batch_from_ipc_file(bytes: &[u8]) -> Result<RecordBatch> {
    let reader =
        FileReader::try_new(Cursor::new(bytes), None).map_err(|source| TestkitError::Arrow {
            context: "opening Arrow IPC FileReader".to_owned(),
            source,
        })?;
    let schema = reader.schema();
    let mut batches = Vec::new();
    for item in reader {
        batches.push(item.map_err(|source| TestkitError::Arrow {
            context: "reading batch from Arrow IPC file".to_owned(),
            source,
        })?);
    }
    extract_single_batch(schema, batches, "Arrow IPC file")
}

fn extract_single_batch(
    schema: SchemaRef,
    mut batches: Vec<RecordBatch>,
    context: &str,
) -> Result<RecordBatch> {
    match batches.len() {
        0 => Ok(RecordBatch::new_empty(schema)),
        1 => batches.pop().ok_or_else(|| TestkitError::InvalidFixture {
            context: context.to_owned(),
            reason: "expected single batch".to_owned(),
        }),
        count => Err(TestkitError::InvalidFixture {
            context: context.to_owned(),
            reason: format!(
                "expected at most 1 RecordBatch, found {count}; use batches_from_* instead"
            ),
        }),
    }
}

fn cell_error(row_idx: usize, col: &OracleColumnSpec, reason: &'static str) -> TestkitError {
    TestkitError::InvalidCell {
        row_idx,
        column: col.name.clone(),
        reason,
    }
}

fn get_cell<'a>(
    row_idx: usize,
    row: &'a Map<String, Value>,
    col: &OracleColumnSpec,
) -> Result<Option<&'a Value>> {
    let value = row
        .get(&col.name)
        .ok_or_else(|| cell_error(row_idx, col, "missing column key in oracle row"))?;
    if value.is_null() {
        if !col.nullable {
            return Err(cell_error(
                row_idx,
                col,
                "null value in non-nullable column",
            ));
        }
        return Ok(None);
    }
    Ok(Some(value))
}

fn build_column_array(
    col: &OracleColumnSpec,
    logical: &LogicalType,
    rows: &[Map<String, Value>],
) -> Result<ArrayRef> {
    let len = rows.len();
    match logical {
        LogicalType::Boolean => {
            let mut builder = BooleanBuilder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::Bool(v)) => builder.append_value(*v),
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON boolean")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Int8 => {
            let mut builder = Int8Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::Number(n)) => {
                        let raw = n
                            .as_i64()
                            .ok_or_else(|| cell_error(row_idx, col, "expected signed integer"))?;
                        let v = i8::try_from(raw)
                            .map_err(|_| cell_error(row_idx, col, "integer out of int8 range"))?;
                        builder.append_value(v);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON number")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Int16 => {
            let mut builder = Int16Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::Number(n)) => {
                        let raw = n
                            .as_i64()
                            .ok_or_else(|| cell_error(row_idx, col, "expected signed integer"))?;
                        let v = i16::try_from(raw)
                            .map_err(|_| cell_error(row_idx, col, "integer out of int16 range"))?;
                        builder.append_value(v);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON number")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Int32 => {
            let mut builder = Int32Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::Number(n)) => {
                        let raw = n
                            .as_i64()
                            .ok_or_else(|| cell_error(row_idx, col, "expected signed integer"))?;
                        let v = i32::try_from(raw)
                            .map_err(|_| cell_error(row_idx, col, "integer out of int32 range"))?;
                        builder.append_value(v);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON number")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Int64 => {
            let mut builder = Int64Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::Number(n)) => {
                        let v = n.as_i64().ok_or_else(|| {
                            cell_error(row_idx, col, "integer out of int64 range")
                        })?;
                        builder.append_value(v);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON number")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::UInt8 => {
            let mut builder = UInt8Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::Number(n)) => {
                        let raw = n
                            .as_u64()
                            .ok_or_else(|| cell_error(row_idx, col, "expected unsigned integer"))?;
                        let v = u8::try_from(raw)
                            .map_err(|_| cell_error(row_idx, col, "integer out of uint8 range"))?;
                        builder.append_value(v);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON number")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Float32 => {
            let mut builder = Float32Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::Number(n)) => {
                        let v = n
                            .to_string()
                            .parse::<f32>()
                            .map_err(|_| cell_error(row_idx, col, "invalid float32 literal"))?;
                        if !v.is_finite() {
                            return Err(cell_error(row_idx, col, "float32 literal out of range"));
                        }
                        builder.append_value(v);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON number")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Float64 => {
            let mut builder = Float64Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::Number(n)) => {
                        let v = n.as_f64().filter(|x| x.is_finite()).ok_or_else(|| {
                            cell_error(row_idx, col, "float64 literal out of range")
                        })?;
                        builder.append_value(v);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON number")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Decimal { precision, scale } => {
            let mut builder = Decimal128Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let unscaled = parse_decimal_i128(s, *precision, *scale)
                            .map_err(|reason| cell_error(row_idx, col, reason))?;
                        builder.append_value(unscaled);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected decimal string")),
                }
            }
            let array = builder
                .finish()
                .with_precision_and_scale(*precision, *scale)
                .map_err(|source| TestkitError::Arrow {
                    context: format!("applying decimal({precision},{scale}) to `{}`", col.name),
                    source,
                })?;
            Ok(Arc::new(array))
        }
        LogicalType::Utf8 => {
            let mut builder = StringBuilder::with_capacity(len, len.saturating_mul(16));
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => builder.append_value(s),
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON string")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::LargeUtf8 => {
            let mut builder = LargeStringBuilder::with_capacity(len, len.saturating_mul(16));
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => builder.append_value(s),
                    Some(_) => return Err(cell_error(row_idx, col, "expected JSON string")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Binary => {
            let mut builder = BinaryBuilder::with_capacity(len, len.saturating_mul(16));
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let bytes =
                            decode_hex_0x(s).map_err(|reason| cell_error(row_idx, col, reason))?;
                        builder.append_value(bytes);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected 0x hex string")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::LargeBinary => {
            let mut builder = LargeBinaryBuilder::with_capacity(len, len.saturating_mul(16));
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let bytes =
                            decode_hex_0x(s).map_err(|reason| cell_error(row_idx, col, reason))?;
                        builder.append_value(bytes);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected 0x hex string")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::FixedSizeBinary(byte_width) => {
            let expected_len = usize::try_from(*byte_width)
                .map_err(|_| cell_error(0, col, "invalid fixed-size binary width"))?;
            let mut builder = FixedSizeBinaryBuilder::with_capacity(len, *byte_width);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let bytes =
                            decode_hex_0x(s).map_err(|reason| cell_error(row_idx, col, reason))?;
                        if bytes.len() != expected_len {
                            return Err(cell_error(
                                row_idx,
                                col,
                                "hex binary length does not match fixed byte width",
                            ));
                        }
                        builder
                            .append_value(&bytes)
                            .map_err(|source| TestkitError::Arrow {
                                context: format!("appending fixed-size binary to `{}`", col.name),
                                source,
                            })?;
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected 0x hex string")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Uuid => {
            let mut builder = FixedSizeBinaryBuilder::with_capacity(len, 16);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let bytes = parse_uuid_bytes(s)
                            .map_err(|reason| cell_error(row_idx, col, reason))?;
                        builder
                            .append_value(bytes)
                            .map_err(|source| TestkitError::Arrow {
                                context: format!("appending UUID bytes to `{}`", col.name),
                                source,
                            })?;
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected UUID string")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Date32 => {
            let mut builder = Date32Builder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let days = parse_iso8601_date(s)
                            .map_err(|reason| cell_error(row_idx, col, reason))?;
                        builder.append_value(days);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected ISO-8601 date")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::Time64Nanosecond => {
            let mut builder = Time64NanosecondBuilder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let nanos = parse_iso8601_time_nanos(s)
                            .map_err(|reason| cell_error(row_idx, col, reason))?;
                        builder.append_value(nanos);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected ISO-8601 time")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::TimestampMicrosecond => {
            let mut builder = TimestampMicrosecondBuilder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let micros = parse_iso8601_timestamp_micros(s)
                            .map_err(|reason| cell_error(row_idx, col, reason))?;
                        builder.append_value(micros);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected ISO-8601 timestamp")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::TimestampNanosecond => {
            let mut builder = TimestampNanosecondBuilder::with_capacity(len);
            for (row_idx, row) in rows.iter().enumerate() {
                match get_cell(row_idx, row, col)? {
                    None => builder.append_null(),
                    Some(Value::String(s)) => {
                        let nanos = parse_iso8601_timestamp_nanos(s)
                            .map_err(|reason| cell_error(row_idx, col, reason))?;
                        builder.append_value(nanos);
                    }
                    Some(_) => return Err(cell_error(row_idx, col, "expected ISO-8601 timestamp")),
                }
            }
            Ok(Arc::new(builder.finish()))
        }
        LogicalType::List(_) => Err(TestkitError::TypeMapping {
            column: col.name.clone(),
            sql_type: col.sql_type.clone(),
            source: unbak_types::TypeError::Unsupported {
                source_kind: "oracle",
                native_type: col.sql_type.clone(),
                reason: "list types are not supported in oracle fixtures",
            },
        }),
    }
}

pub(crate) fn decode_hex_0x(input: &str) -> std::result::Result<Vec<u8>, &'static str> {
    let hex = input
        .strip_prefix("0x")
        .or_else(|| input.strip_prefix("0X"))
        .ok_or("binary literal must start with 0x prefix")?;
    decode_hex_raw(hex)
}

pub(crate) fn decode_hex_raw(hex: &str) -> std::result::Result<Vec<u8>, &'static str> {
    let (pairs, remainder) = hex.as_bytes().as_chunks::<2>();
    if !remainder.is_empty() {
        return Err("hex string must have an even number of digits");
    }
    let mut out = Vec::with_capacity(pairs.len());
    for &[hi_byte, lo_byte] in pairs {
        let hi = hex_nibble(hi_byte)?;
        let lo = hex_nibble(lo_byte)?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> std::result::Result<u8, &'static str> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err("invalid hexadecimal character"),
    }
}

fn parse_uuid_bytes(input: &str) -> std::result::Result<[u8; 16], &'static str> {
    let bytes = input.as_bytes();
    if bytes.len() != 36
        || bytes[8] != b'-'
        || bytes[13] != b'-'
        || bytes[18] != b'-'
        || bytes[23] != b'-'
    {
        return Err("UUID must be in canonical 8-4-4-4-12 hyphenated format");
    }

    let mut out = [0_u8; 16];
    let mut hex_nibbles = [0_u8; 32];
    let mut n = 0_usize;
    for (idx, &b) in bytes.iter().enumerate() {
        if idx == 8 || idx == 13 || idx == 18 || idx == 23 {
            continue;
        }
        hex_nibbles[n] = hex_nibble(b)?;
        n += 1;
    }
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = (hex_nibbles[i * 2] << 4) | hex_nibbles[i * 2 + 1];
    }
    Ok(out)
}

fn parse_decimal_i128(
    input: &str,
    precision: u8,
    scale: i8,
) -> std::result::Result<i128, &'static str> {
    let s = input.trim();
    if s.is_empty() {
        return Err("empty decimal string");
    }
    let scale_usize = usize::try_from(scale).map_err(|_| "negative decimal scale")?;

    let (negative, rest) = if let Some(stripped) = s.strip_prefix('-') {
        (true, stripped)
    } else if let Some(stripped) = s.strip_prefix('+') {
        (false, stripped)
    } else {
        (false, s)
    };

    let (whole_str, frac_str) = match rest.split_once('.') {
        Some((w, f)) => {
            if f.contains('.') {
                return Err("multiple decimal points in decimal literal");
            }
            (w, f)
        }
        None => (rest, ""),
    };

    if whole_str.is_empty() && frac_str.is_empty() {
        return Err("decimal literal contains no digits");
    }
    if frac_str.len() > scale_usize {
        return Err("decimal fractional digits exceed column scale");
    }

    let mut magnitude: u128 = 0;
    for &b in whole_str.as_bytes().iter().chain(frac_str.as_bytes()) {
        if !b.is_ascii_digit() {
            return Err("non-digit character in decimal literal");
        }
        let digit = u128::from(b - b'0');
        magnitude = magnitude
            .checked_mul(10)
            .and_then(|v| v.checked_add(digit))
            .ok_or("decimal literal overflows 128-bit integer")?;
    }

    let pad_zeros = scale_usize - frac_str.len();
    for _ in 0..pad_zeros {
        magnitude = magnitude
            .checked_mul(10)
            .ok_or("decimal scaling overflows 128-bit integer")?;
    }

    let max_exclusive = 10_u128
        .checked_pow(u32::from(precision))
        .ok_or("decimal precision out of bounds")?;
    if magnitude >= max_exclusive {
        return Err("decimal literal exceeds column precision");
    }

    let signed = i128::try_from(magnitude).map_err(|_| "decimal literal overflows i128")?;
    if negative {
        signed
            .checked_neg()
            .ok_or("decimal negation overflows i128")
    } else {
        Ok(signed)
    }
}

/// Convert a validated proleptic Gregorian calendar date to signed days since `1970-01-01`.
///
/// Uses Howard Hinnant's civil-from-days / days-from-civil algorithm, exact across
/// `0001-01-01` through `9999-12-31`.
pub(crate) fn days_from_civil(
    year: i32,
    month: u32,
    day: u32,
) -> std::result::Result<i32, &'static str> {
    if !(1..=9999).contains(&year) || !(1..=12).contains(&month) {
        return Err("date year or month out of range");
    }
    let max_day = days_in_month(year, month);
    if day == 0 || day > max_day {
        return Err("date day out of range for month");
    }

    Ok(unbak_core::calendar::days_from_civil(year, month, day))
}

fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

pub(crate) fn parse_iso8601_date(input: &str) -> std::result::Result<i32, &'static str> {
    let bytes = input.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return Err("date must match YYYY-MM-DD");
    }
    let year = parse_ascii_u32(&bytes[0..4])?;
    let month = parse_ascii_u32(&bytes[5..7])?;
    let day = parse_ascii_u32(&bytes[8..10])?;
    let year_i32 = i32::try_from(year).map_err(|_| "date year out of range")?;
    days_from_civil(year_i32, month, day)
}

fn parse_time_parts(input: &str) -> std::result::Result<(i64, &str), &'static str> {
    let (hms, frac) = match input.split_once('.') {
        Some((t, f)) => {
            if f.is_empty() || f.contains('.') {
                return Err("malformed fractional seconds");
            }
            (t, f)
        }
        None => (input, ""),
    };
    let bytes = hms.as_bytes();
    if bytes.len() != 8 || bytes[2] != b':' || bytes[5] != b':' {
        return Err("time must match HH:MM:SS[.f...]");
    }
    let hour = parse_ascii_u32(&bytes[0..2])?;
    let minute = parse_ascii_u32(&bytes[3..5])?;
    let second = parse_ascii_u32(&bytes[6..8])?;
    if hour > 23 || minute > 59 || second > 59 {
        return Err("time hour/minute/second out of range");
    }
    let secs_in_day = i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second);
    Ok((secs_in_day, frac))
}

fn parse_fractional_scaled(
    frac: &str,
    target_digits: usize,
) -> std::result::Result<i64, &'static str> {
    if frac.len() > target_digits {
        return Err("fractional seconds exceed target precision");
    }
    let mut value: i64 = 0;
    for &b in frac.as_bytes() {
        if !b.is_ascii_digit() {
            return Err("non-digit in fractional seconds");
        }
        value = value
            .checked_mul(10)
            .and_then(|v| v.checked_add(i64::from(b - b'0')))
            .ok_or("fractional seconds overflow")?;
    }
    for _ in 0..(target_digits - frac.len()) {
        value = value
            .checked_mul(10)
            .ok_or("fractional seconds scaling overflow")?;
    }
    Ok(value)
}

fn parse_iso8601_time_nanos(input: &str) -> std::result::Result<i64, &'static str> {
    let (secs_in_day, frac) = parse_time_parts(input)?;
    let nanos = parse_fractional_scaled(frac, 9)?;
    secs_in_day
        .checked_mul(NANOS_PER_SEC)
        .and_then(|v| v.checked_add(nanos))
        .ok_or("time nanoseconds overflow i64")
}

fn split_datetime(input: &str) -> std::result::Result<(&str, &str), &'static str> {
    input
        .split_once('T')
        .or_else(|| input.split_once(' '))
        .ok_or("timestamp must contain 'T' or space date-time separator")
}

pub(crate) fn parse_iso8601_timestamp_micros(
    input: &str,
) -> std::result::Result<i64, &'static str> {
    let (date_part, time_part) = split_datetime(input)?;
    let days = i64::from(parse_iso8601_date(date_part)?);
    let (secs_in_day, frac) = parse_time_parts(time_part)?;
    let micros = parse_fractional_scaled(frac, 6)?;
    days.checked_mul(MICROS_PER_DAY)
        .and_then(|v| v.checked_add(secs_in_day.checked_mul(MICROS_PER_SEC)?))
        .and_then(|v| v.checked_add(micros))
        .ok_or("timestamp microseconds overflow i64")
}

fn parse_iso8601_timestamp_nanos(input: &str) -> std::result::Result<i64, &'static str> {
    let (date_part, time_part) = split_datetime(input)?;
    let days = i64::from(parse_iso8601_date(date_part)?);
    let (secs_in_day, frac) = parse_time_parts(time_part)?;
    let nanos = parse_fractional_scaled(frac, 9)?;
    days.checked_mul(NANOS_PER_DAY)
        .and_then(|v| v.checked_add(secs_in_day.checked_mul(NANOS_PER_SEC)?))
        .and_then(|v| v.checked_add(nanos))
        .ok_or("timestamp nanoseconds overflow i64")
}

fn parse_ascii_u32(bytes: &[u8]) -> std::result::Result<u32, &'static str> {
    if bytes.is_empty() {
        return Err("empty numeric field");
    }
    let mut acc: u32 = 0;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return Err("non-digit in numeric field");
        }
        acc = acc
            .checked_mul(10)
            .and_then(|v| v.checked_add(u32::from(b - b'0')))
            .ok_or("numeric field overflow")?;
    }
    Ok(acc)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::compare_batches;
    use arrow_array::{Array, Decimal128Array, FixedSizeBinaryArray, Int32Array};
    use arrow_schema::DataType;
    use unbak_types::{LOGICAL_TYPE_METADATA_KEY, LOGICAL_TYPE_UUID_TAG};

    #[test]
    fn loads_p0_types_matrix_with_canonical_schema_and_values() {
        let table = load_p0_types_matrix().expect("load p0_types_matrix");
        assert_eq!(table.row_count(), 30);
        assert_eq!(table.num_columns(), 24);
        assert_eq!(table.metadata().table, "p0_types_matrix");
        assert_eq!(table.metadata().schema, "dbo");

        let schema = table.schema();
        let uuid_field = schema.field_with_name("col_uuid").expect("col_uuid field");
        assert_eq!(uuid_field.data_type(), &DataType::FixedSizeBinary(16));
        assert_eq!(
            uuid_field.metadata().get(LOGICAL_TYPE_METADATA_KEY),
            Some(&LOGICAL_TYPE_UUID_TAG.to_owned())
        );
        assert_eq!(
            LogicalType::from_arrow_field(uuid_field).expect("uuid logical type"),
            LogicalType::Uuid
        );

        let bin16_field = schema
            .field_with_name("col_binary")
            .expect("col_binary field");
        assert_eq!(bin16_field.data_type(), &DataType::FixedSizeBinary(16));
        assert!(
            bin16_field
                .metadata()
                .get(LOGICAL_TYPE_METADATA_KEY)
                .is_none()
        );
        assert_eq!(
            LogicalType::from_arrow_field(bin16_field).expect("binary16 logical type"),
            LogicalType::FixedSizeBinary(16)
        );

        // Spot-check row 11 (index 10) has all nullable columns NULL and id == 11.
        let batch = table.batch();
        let ids = batch
            .column(0)
            .as_any()
            .downcast_ref::<Int32Array>()
            .expect("id int32");
        assert_eq!(ids.value(10), 11);
        for col_idx in 1..batch.num_columns() {
            assert!(
                batch.column(col_idx).is_null(10),
                "expected row 11 col {col_idx} to be NULL"
            );
        }

        // Spot-check row 1 (index 0) decimal and uuid byte encoding.
        let col_decimal = batch
            .column_by_name("col_decimal")
            .expect("col_decimal")
            .as_any()
            .downcast_ref::<Decimal128Array>()
            .expect("decimal128");
        assert_eq!(col_decimal.value(0), 123_456_789);

        let col_uuid = batch
            .column_by_name("col_uuid")
            .expect("col_uuid")
            .as_any()
            .downcast_ref::<FixedSizeBinaryArray>()
            .expect("uuid fixed binary");
        assert_eq!(
            col_uuid.value(0),
            &[
                0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x0E,
                0x0F, 0x10
            ]
        );
    }

    #[test]
    fn loads_p0_synthetic_patients_with_expected_dimensions() {
        let table = load_p0_synthetic_patients().expect("load p0_synthetic_patients");
        assert_eq!(table.row_count(), 50);
        assert_eq!(table.num_columns(), 11);
        assert_eq!(table.metadata().table, "p0_synthetic_patients");
    }

    #[test]
    fn oracle_batches_round_trip_losslessly_through_arrow_ipc_stream_and_file() {
        for table in [
            load_p0_types_matrix().expect("matrix"),
            load_p0_synthetic_patients().expect("patients"),
        ] {
            let expected = table.batch();

            let stream_bytes = batch_to_ipc_stream(expected).expect("encode IPC stream");
            let stream_decoded = batch_from_ipc_stream(&stream_bytes).expect("decode IPC stream");
            compare_batches(expected, &stream_decoded)
                .expect("IPC stream round-trip must be byte-exact");

            let file_bytes = batch_to_ipc_file(expected).expect("encode IPC file");
            let file_decoded = batch_from_ipc_file(&file_bytes).expect("decode IPC file");
            compare_batches(expected, &file_decoded)
                .expect("IPC file round-trip must be byte-exact");
        }
    }

    #[test]
    fn date_and_timestamp_parsers_handle_calendar_boundaries() {
        assert_eq!(parse_iso8601_date("1970-01-01").expect("epoch"), 0);
        assert_eq!(parse_iso8601_date("1970-01-02").expect("epoch+1"), 1);
        assert_eq!(parse_iso8601_date("1969-12-31").expect("epoch-1"), -1);
        assert_eq!(
            parse_iso8601_date("0001-01-01").expect("min date"),
            -719_162
        );
        assert_eq!(
            parse_iso8601_date("9999-12-31").expect("max date"),
            2_932_896
        );
        assert!(parse_iso8601_date("2024-02-29").is_ok());
        assert!(parse_iso8601_date("2023-02-29").is_err());

        assert_eq!(
            parse_iso8601_timestamp_micros("1970-01-01T00:00:00.000000").expect("ts 0"),
            0
        );
        assert_eq!(
            parse_iso8601_timestamp_micros("1969-12-31T23:59:59.999999").expect("ts -1"),
            -1
        );
        assert_eq!(
            parse_iso8601_timestamp_micros("1970-01-01T00:00:00.000001").expect("ts +1"),
            1
        );
        assert_eq!(
            parse_iso8601_time_nanos("23:59:59.9999999").expect("max time(7)"),
            86_399_999_999_900
        );
    }

    #[test]
    fn parse_sql_type_handles_all_p0_and_lob_forms() {
        let mapper = MssqlTypeMapper;
        let dec = parse_mssql_native_type("DECIMAL(18, 4)", true).expect("decimal");
        assert_eq!(
            mapper.to_logical(&dec).expect("map decimal"),
            LogicalType::Decimal {
                precision: 18,
                scale: 4,
            }
        );

        let lob = parse_mssql_native_type("NVARCHAR(MAX)", true).expect("parse max");
        assert_eq!(lob.max_length, Some(-1));
        assert_eq!(mapper.to_logical(&lob).expect("map max"), LogicalType::Utf8);
        let text = parse_mssql_native_type("TEXT", true).expect("parse text");
        assert!(mapper.to_logical(&text).is_err());

        let dt7 = parse_mssql_native_type("DATETIME2(7)", false).expect("dt2(7)");
        assert_eq!(
            mapper.to_logical(&dt7).expect("map dt2(7)"),
            LogicalType::TimestampNanosecond
        );
    }

    #[test]
    fn ipc_helpers_handle_multi_batch_and_empty_streams_and_files() {
        let table = load_p0_types_matrix().expect("matrix");
        let full = table.batch();
        let part_a = full.slice(0, 12);
        let part_b = full.slice(12, 18);
        let schema = full.schema();

        let stream_bytes =
            batches_to_ipc_stream(&schema, &[part_a.clone(), part_b.clone()]).expect("stream");
        let stream_out = batches_from_ipc_stream(&stream_bytes).expect("read stream");
        assert_eq!(stream_out.len(), 2);
        crate::diff::compare_batch_slices(
            std::slice::from_ref(full),
            &stream_out,
            crate::diff::CompareOrder::Exact,
        )
        .expect("multi-batch stream must match full oracle");

        let file_bytes = batches_to_ipc_file(&schema, &[part_a, part_b]).expect("file");
        let file_out = batches_from_ipc_file(&file_bytes).expect("read file");
        assert_eq!(file_out.len(), 2);
        crate::diff::compare_batch_slices(
            std::slice::from_ref(full),
            &file_out,
            crate::diff::CompareOrder::Exact,
        )
        .expect("multi-batch file must match full oracle");

        // Empty batch round-trip preserves schema and metadata.
        let empty = RecordBatch::new_empty(Arc::clone(&schema));
        let empty_stream = batch_to_ipc_stream(&empty).expect("empty stream");
        let empty_decoded = batch_from_ipc_stream(&empty_stream).expect("decode empty stream");
        compare_batches(&empty, &empty_decoded).expect("empty stream round-trip matches");
    }

    #[test]
    fn oracle_loader_rejects_malformed_versions_counts_and_cells_without_leaking_values() {
        let bad_version = r#"{
            "format_version": 99,
            "database": "d",
            "source_backup": "b.bak",
            "schema": "dbo",
            "table": "t",
            "order_by": ["id"],
            "row_count": 0,
            "columns": [{"name": "id", "sql_type": "INT", "nullable": false, "encoding": "int32"}],
            "rows": []
        }"#;
        assert!(matches!(
            load_oracle_json(bad_version),
            Err(TestkitError::UnsupportedFormatVersion {
                expected: 1,
                actual: 99,
                ..
            })
        ));

        let secret_bad_decimal = "SECRET_900-00-0001_BAD";
        let bad_cell = format!(
            r#"{{
                "format_version": 1,
                "database": "d",
                "source_backup": "b.bak",
                "schema": "dbo",
                "table": "t",
                "order_by": ["id"],
                "row_count": 1,
                "columns": [
                    {{"name": "id", "sql_type": "INT", "nullable": false, "encoding": "int32"}},
                    {{"name": "amt", "sql_type": "DECIMAL(10,2)", "nullable": false, "encoding": "decimal_string"}}
                ],
                "rows": [{{"id": 1, "amt": "{secret_bad_decimal}"}}]
            }}"#
        );
        let err = load_oracle_json(&bad_cell).expect_err("invalid decimal must fail");
        assert!(matches!(err, TestkitError::InvalidCell { row_idx: 0, .. }));
        assert!(!err.to_string().contains(secret_bad_decimal));
        assert!(!format!("{err:?}").contains(secret_bad_decimal));
    }

    #[test]
    fn oracle_loader_sql_parser_ipc_and_cell_error_paths_are_comprehensive() {
        // 1. into_batch + file Io + JSON parse + CountMismatch + zero columns + unsupported SQL type.
        let t = load_p0_synthetic_patients().expect("patients");
        let owned_batch = t.into_batch();
        assert_eq!(owned_batch.num_rows(), 50);

        assert!(matches!(
            load_oracle_file(std::env::temp_dir().join("nonexistent-oracle.json")),
            Err(TestkitError::Io { .. })
        ));
        assert!(matches!(
            load_oracle_json("{not valid json"),
            Err(TestkitError::Json { .. })
        ));
        assert!(matches!(
            load_oracle_json(
                r#"{"format_version":1,"database":"d","source_backup":"b","schema":"dbo","table":"t","order_by":[],"row_count":2,"columns":[{"name":"id","sql_type":"INT","nullable":false,"encoding":"int32"}],"rows":[]}"#
            ),
            Err(TestkitError::CountMismatch { .. })
        ));
        assert!(matches!(
            load_oracle_json(
                r#"{"format_version":1,"database":"d","source_backup":"b","schema":"dbo","table":"t","order_by":[],"row_count":0,"columns":[],"rows":[]}"#
            ),
            Err(TestkitError::InvalidFixture { .. })
        ));
        assert!(matches!(
            load_oracle_json(
                r#"{"format_version":1,"database":"d","source_backup":"b","schema":"dbo","table":"t","order_by":[],"row_count":0,"columns":[{"name":"x","sql_type":"GEOGRAPHY","nullable":true,"encoding":"str"}],"rows":[]}"#
            ),
            Err(TestkitError::TypeMapping { .. })
        ));

        // 2. parse_mssql_native_type valid single-param & all malformed forms.
        let dec1 = parse_mssql_native_type("DECIMAL(12)", false).expect("dec(12)");
        assert_eq!(dec1.precision, Some(12));
        let flt = parse_mssql_native_type("FLOAT(24)", true).expect("float(24)");
        assert_eq!(flt.precision, Some(24));

        for bad_sql in [
            "",
            "INT)",
            "VARCHAR(10",
            "(10)",
            "VARCHAR()",
            "DECIMAL(bad)",
            "DECIMAL(bad, 2)",
            "DECIMAL(10, bad)",
            "DECIMAL(10, 2, 1)",
            "VARCHAR(bad)",
            "VARCHAR(10, 20)",
            "TIME(bad)",
            "TIME(1, 2)",
            "FLOAT(bad)",
            "FLOAT(24, 2)",
            "INT(4)",
        ] {
            assert!(
                matches!(
                    parse_mssql_native_type(bad_sql, true),
                    Err(TestkitError::InvalidFixture { .. })
                ),
                "expected InvalidFixture for `{bad_sql}`"
            );
        }

        // 3. IPC error paths: invalid bytes, 0-batch schema-only stream/file, multi-batch rejection, schema mismatch.
        assert!(batches_from_ipc_stream(b"bad-ipc").is_err());
        assert!(batch_from_ipc_stream(b"bad-ipc").is_err());
        assert!(batches_from_ipc_file(b"bad-ipc").is_err());
        assert!(batch_from_ipc_file(b"bad-ipc").is_err());

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", false).expect("id"),
        ]));
        let zero_stream = batches_to_ipc_stream(&schema, &[]).expect("zero stream");
        assert_eq!(
            batch_from_ipc_stream(&zero_stream)
                .expect("empty")
                .num_rows(),
            0
        );
        let zero_file = batches_to_ipc_file(&schema, &[]).expect("zero file");
        assert_eq!(
            batch_from_ipc_file(&zero_file).expect("empty").num_rows(),
            0
        );

        let b1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int32Array::from(vec![1]))],
        )
        .expect("b1");
        let two_stream = batches_to_ipc_stream(&schema, &[b1.clone(), b1.clone()]).expect("2s");
        assert!(matches!(
            batch_from_ipc_stream(&two_stream),
            Err(TestkitError::InvalidFixture { .. })
        ));
        let two_file = batches_to_ipc_file(&schema, &[b1.clone(), b1.clone()]).expect("2f");
        assert!(matches!(
            batch_from_ipc_file(&two_file),
            Err(TestkitError::InvalidFixture { .. })
        ));

        let wrong_schema = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", false).expect("id"),
            LogicalType::Utf8
                .to_arrow_field("extra", false)
                .expect("extra"),
        ]));
        let bad_stream =
            batches_to_ipc_stream(&wrong_schema, std::slice::from_ref(&b1)).expect("write");
        assert!(batches_from_ipc_stream(&bad_stream).is_err());
        assert!(batch_from_ipc_stream(&bad_stream).is_err());
        let bad_file =
            batches_to_ipc_file(&wrong_schema, std::slice::from_ref(&b1)).expect("write");
        assert!(batches_from_ipc_file(&bad_file).is_err());
        assert!(batch_from_ipc_file(&bad_file).is_err());

        // 4. build_column_array direct coverage for Int8, LargeUtf8, LargeBinary, TimestampNanosecond + all error branches.
        let mk_col = |name: &str, nullable: bool| OracleColumnSpec {
            name: name.to_owned(),
            sql_type: "INT".to_owned(),
            nullable,
            encoding: "raw".to_owned(),
        };
        let row_of = |k: &str, v: Value| -> Vec<Map<String, Value>> {
            let mut m = Map::new();
            m.insert(k.to_owned(), v);
            vec![m]
        };

        // Missing key & null in non-nullable column.
        let empty_rows = vec![Map::new()];
        assert!(matches!(
            build_column_array(&mk_col("c", true), &LogicalType::Int32, &empty_rows),
            Err(TestkitError::InvalidCell { .. })
        ));
        assert!(matches!(
            build_column_array(
                &mk_col("c", false),
                &LogicalType::Int32,
                &row_of("c", Value::Null)
            ),
            Err(TestkitError::InvalidCell { .. })
        ));

        // Int8 valid/null/errors.
        let mut r_i8 = row_of("c", Value::from(-42));
        r_i8.extend(row_of("c", Value::Null));
        assert_eq!(
            build_column_array(&mk_col("c", true), &LogicalType::Int8, &r_i8)
                .expect("i8")
                .len(),
            2
        );
        assert!(
            build_column_array(
                &mk_col("c", true),
                &LogicalType::Int8,
                &row_of("c", Value::from(200))
            )
            .is_err()
        );
        assert!(
            build_column_array(
                &mk_col("c", true),
                &LogicalType::Int8,
                &row_of("c", Value::from(1.5))
            )
            .is_err()
        );
        assert!(
            build_column_array(
                &mk_col("c", true),
                &LogicalType::Int8,
                &row_of("c", Value::from("x"))
            )
            .is_err()
        );

        // LargeUtf8 valid/null/error.
        let mut r_ls = row_of("c", Value::from("hello"));
        r_ls.extend(row_of("c", Value::Null));
        assert_eq!(
            build_column_array(&mk_col("c", true), &LogicalType::LargeUtf8, &r_ls)
                .expect("ls")
                .len(),
            2
        );
        assert!(
            build_column_array(
                &mk_col("c", true),
                &LogicalType::LargeUtf8,
                &row_of("c", Value::from(1))
            )
            .is_err()
        );

        // LargeBinary valid/null/error.
        let mut r_lb = row_of("c", Value::from("0X0a1b"));
        r_lb.extend(row_of("c", Value::Null));
        assert_eq!(
            build_column_array(&mk_col("c", true), &LogicalType::LargeBinary, &r_lb)
                .expect("lb")
                .len(),
            2
        );
        assert!(
            build_column_array(
                &mk_col("c", true),
                &LogicalType::LargeBinary,
                &row_of("c", Value::from(1))
            )
            .is_err()
        );

        // TimestampNanosecond valid/null/error.
        let mut r_ts = row_of("c", Value::from("1970-01-01 00:00:00.000000001"));
        r_ts.extend(row_of("c", Value::Null));
        assert_eq!(
            build_column_array(&mk_col("c", true), &LogicalType::TimestampNanosecond, &r_ts)
                .expect("ts_ns")
                .len(),
            2
        );
        assert!(
            build_column_array(
                &mk_col("c", true),
                &LogicalType::TimestampNanosecond,
                &row_of("c", Value::from(123))
            )
            .is_err()
        );

        // Wrong JSON types & range overflows across all remaining types.
        let bad_cases: Vec<(LogicalType, Value)> = vec![
            (LogicalType::Boolean, Value::from(1)),
            (LogicalType::Int16, Value::from(1.5)),
            (LogicalType::Int16, Value::from(40_000)),
            (LogicalType::Int16, Value::from("x")),
            (LogicalType::Int32, Value::from(1.5)),
            (LogicalType::Int32, Value::from(3_000_000_000_i64)),
            (LogicalType::Int32, Value::from("x")),
            (LogicalType::Int64, Value::from(1.5)),
            (LogicalType::Int64, Value::from("x")),
            (LogicalType::UInt8, Value::from(-1)),
            (LogicalType::UInt8, Value::from(300)),
            (LogicalType::UInt8, Value::from("x")),
            (LogicalType::Float32, Value::from(1e300_f64)),
            (LogicalType::Float32, Value::from("x")),
            (LogicalType::Float64, Value::from("x")),
            (
                LogicalType::Decimal {
                    precision: 10,
                    scale: 2,
                },
                Value::from(12),
            ),
            (LogicalType::Utf8, Value::from(12)),
            (LogicalType::Binary, Value::from(12)),
            (LogicalType::FixedSizeBinary(4), Value::from("0x0102")),
            (LogicalType::FixedSizeBinary(4), Value::from(12)),
            (LogicalType::Uuid, Value::from("not-a-uuid")),
            (LogicalType::Uuid, Value::from(12)),
            (LogicalType::Date32, Value::from("bad-date")),
            (LogicalType::Date32, Value::from(12)),
            (LogicalType::Time64Nanosecond, Value::from("bad-time")),
            (LogicalType::Time64Nanosecond, Value::from(12)),
            (LogicalType::TimestampMicrosecond, Value::from("bad-ts")),
            (LogicalType::TimestampMicrosecond, Value::from(12)),
        ];
        for (logical, val) in bad_cases {
            assert!(
                build_column_array(&mk_col("c", true), &logical, &row_of("c", val.clone()))
                    .is_err(),
                "expected error for {logical:?} with {val:?}"
            );
        }

        // 5. Helper parser edge & error branches.
        assert_eq!(decode_hex_0x("0X0a1f").expect("0X"), vec![0x0a, 0x1f]);
        assert!(decode_hex_0x("deadbeef").is_err());
        assert!(decode_hex_raw("abc").is_err());
        assert!(decode_hex_raw("zz").is_err());

        assert!(parse_uuid_bytes("too-short").is_err());
        assert!(parse_decimal_i128("", 10, 2).is_err());
        assert_eq!(parse_decimal_i128("+1.5", 10, 4).expect("+1.5"), 15_000);
        assert!(parse_decimal_i128("1.2.3", 10, 2).is_err());
        assert!(parse_decimal_i128(".", 10, 2).is_err());
        assert!(parse_decimal_i128("1.234", 10, 2).is_err());
        assert!(parse_decimal_i128("99999", 4, 0).is_err());

        assert!(days_from_civil(0, 1, 1).is_err());
        assert!(days_from_civil(2024, 13, 1).is_err());
        assert_eq!(days_in_month(2024, 13), 0);
        assert!(parse_iso8601_date("2024/01/01").is_err());
        assert!(parse_ascii_u32(b"").is_err());
        assert!(parse_ascii_u32(b"1a").is_err());

        assert!(parse_time_parts("12:00:00.").is_err());
        assert!(parse_time_parts("12:00:00.1.2").is_err());
        assert!(parse_time_parts("12:00").is_err());
        assert!(parse_time_parts("24:00:00").is_err());
        assert!(parse_fractional_scaled("1234567", 6).is_err());
        assert!(parse_fractional_scaled("12a", 6).is_err());
        assert!(parse_iso8601_timestamp_micros("2024-01-01").is_err());
        assert_eq!(
            parse_iso8601_timestamp_nanos("1970-01-01T00:00:00.000000001").expect("ns"),
            1
        );
    }
}
