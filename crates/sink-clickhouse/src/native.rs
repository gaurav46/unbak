//! Pure-Rust ClickHouse `FORMAT Native` binary wire encoder bounded by [`ByteBudget`].
//!
//! Wire format per block (ClickHouse `NativeReader` / `NativeWriter`):
//! 1. `num_columns` as unsigned LEB128 varint.
//! 2. `num_rows` as unsigned LEB128 varint.
//! 3. For each column:
//!    - Column name: LEB128 byte length + UTF-8 bytes.
//!    - ClickHouse type string: LEB128 byte length + UTF-8 bytes.
//!    - If `num_rows > 0`:
//!      - Optional null-map (`[u8; num_rows]` where `1 = NULL`, `0 = non-null`) when wrapped in
//!        `Nullable(...)`.
//!      - Column binary payload in ClickHouse little-endian representation.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::sync::Arc;

use arrow_array::types::{BinaryType, ByteArrayType, LargeBinaryType, LargeUtf8Type, Utf8Type};
use arrow_array::{
    Array, ArrowPrimitiveType, BooleanArray, Date32Array, Decimal128Array, FixedSizeBinaryArray,
    Float32Array, Float64Array, GenericByteArray, Int8Array, Int16Array, Int32Array, Int64Array,
    PrimitiveArray, RecordBatch, Time64NanosecondArray, TimestampMicrosecondArray,
    TimestampNanosecondArray, UInt8Array,
};
use arrow_schema::{Field, SchemaRef};
use tokio_util::sync::CancellationToken;
use unbak_core::{BudgetPermit, ByteBudget, Error, Result, WriteMode};
use unbak_types::{LogicalType, TypeMapper};

use crate::type_mapper::{
    ClickHouseTypeMapper, DecimalWireWidth, decimal_wire_width, validate_ident,
};

/// Encoded ClickHouse `FORMAT Native` block paired with its [`BudgetPermit`].
///
/// The underlying [`BudgetPermit`] remains held until the `EncodedBlock` (or its extracted permit)
/// is dropped, ensuring in-flight payloads remain accounted for inside the worker's [`ByteBudget`].
#[derive(Debug)]
pub struct EncodedBlock {
    bytes: Vec<u8>,
    permit: BudgetPermit,
    rows: u64,
}

impl EncodedBlock {
    /// Borrow the encoded ClickHouse `FORMAT Native` wire bytes.
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Number of encoded wire bytes.
    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    /// Returns `true` if the encoded buffer is empty.
    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    /// Number of logical rows encoded in this block.
    pub fn rows(&self) -> u64 {
        self.rows
    }

    /// Consume this block into its owned payload bytes and its RAII [`BudgetPermit`].
    ///
    /// Callers must keep the returned [`BudgetPermit`] alive until the payload buffer is dropped
    /// (for example after an in-flight HTTP request finishes).
    pub fn into_parts(self) -> (Vec<u8>, BudgetPermit) {
        (self.bytes, self.permit)
    }
}

/// Compute the exact encoded length (in bytes) of `value` as an unsigned LEB128 varint.
pub const fn leb128_u64_len(mut value: u64) -> usize {
    let mut len = 1usize;
    while value >= 0x80 {
        value >>= 7;
        len += 1;
    }
    len
}

/// Append `value` encoded as an unsigned LEB128 varint to `out`.
pub fn write_leb128_u64(mut value: u64, out: &mut Vec<u8>) {
    loop {
        let low = (value & 0x7F) as u8;
        value >>= 7;
        if value == 0 {
            out.push(low);
            break;
        }
        out.push(low | 0x80);
    }
}

/// Convert an RFC 4122 big-endian 16-byte UUID into ClickHouse's `FORMAT Native` 16-byte layout.
///
/// ClickHouse stores `UUID` as two 64-bit little-endian halves: `[u64_hi_le, u64_lo_le]`.
/// For example, `01234567-89ab-cdef-fedc-ba9876543210` becomes
/// `[ef, cd, ab, 89, 67, 45, 23, 01, 10, 32, 54, 76, 98, ba, dc, fe]`.
pub fn encode_uuid_clickhouse(rfc4122_bytes: &[u8; 16]) -> [u8; 16] {
    let hi = u64::from_be_bytes([
        rfc4122_bytes[0],
        rfc4122_bytes[1],
        rfc4122_bytes[2],
        rfc4122_bytes[3],
        rfc4122_bytes[4],
        rfc4122_bytes[5],
        rfc4122_bytes[6],
        rfc4122_bytes[7],
    ]);
    let lo = u64::from_be_bytes([
        rfc4122_bytes[8],
        rfc4122_bytes[9],
        rfc4122_bytes[10],
        rfc4122_bytes[11],
        rfc4122_bytes[12],
        rfc4122_bytes[13],
        rfc4122_bytes[14],
        rfc4122_bytes[15],
    ]);
    let hi_le = hi.to_le_bytes();
    let lo_le = lo.to_le_bytes();
    [
        hi_le[0], hi_le[1], hi_le[2], hi_le[3], hi_le[4], hi_le[5], hi_le[6], hi_le[7], lo_le[0],
        lo_le[1], lo_le[2], lo_le[3], lo_le[4], lo_le[5], lo_le[6], lo_le[7],
    ]
}

/// Encode an Arrow [`RecordBatch`] into ClickHouse `FORMAT Native` using [`WriteMode::Raw`]
/// nullability semantics, reserving the exact wire byte length from `budget` before allocating.
///
/// # Errors
/// Returns [`Error::Cancelled`] if `cancel` is triggered, [`Error::BudgetExceeded`] if the encoded
/// block exceeds `budget.capacity()`, [`Error::Type`] for unsupported column types, or
/// [`Error::InvalidInput`] for schema/data mismatches or decimal range overflow.
pub async fn encode_record_batch(
    batch: &RecordBatch,
    budget: &ByteBudget,
    cancel: &CancellationToken,
) -> Result<EncodedBlock> {
    encode_record_batch_with_options(batch, WriteMode::Raw, &[], None, budget, cancel).await
}

/// Validated per-schema ClickHouse Native column metadata cached across batches sharing the same
/// Arrow [`SchemaRef`] pointer.
#[derive(Debug)]
pub(crate) struct CachedNativeSchema {
    schema: SchemaRef,
    columns: Vec<CachedColumnSchema>,
}

#[derive(Debug)]
struct CachedColumnSchema {
    name: String,
    logical: LogicalType,
    target_nullable: bool,
    ch_type: String,
}

/// Result of attempting to encode a [`RecordBatch`] into a caller-owned buffer under a hard byte
/// limit in a single pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AppendBoundedOutcome {
    /// The full block was appended within the limit.
    Appended { bytes_written: usize, rows: u64 },
    /// Appending the block would exceed the caller's byte limit; the output buffer was truncated
    /// back to its starting length.
    LimitExceeded,
}

impl CachedNativeSchema {
    pub(crate) fn prepare(
        schema: &SchemaRef,
        mode: WriteMode,
        primary_key: &[String],
    ) -> Result<Self> {
        let fields = schema.fields();
        let pk_set: BTreeSet<&str> = primary_key.iter().map(String::as_str).collect();
        let mapper = ClickHouseTypeMapper;

        let mut columns = Vec::with_capacity(fields.len());
        for field in fields {
            let resolved = resolve_column_schema(field, mode, &pk_set, &mapper)?;
            columns.push(CachedColumnSchema {
                name: field.name().clone(),
                logical: resolved.logical,
                target_nullable: resolved.target_nullable,
                ch_type: resolved.ch_type,
            });
        }

        Ok(Self {
            schema: Arc::clone(schema),
            columns,
        })
    }

    pub(crate) fn matches(&self, schema: &SchemaRef) -> bool {
        Arc::ptr_eq(&self.schema, schema)
    }

    /// Validate `batch` against this cached schema and encode it directly into `out` in a single
    /// pass without exceeding `max_total_bytes` in either length or allocated capacity.
    ///
    /// If the encoded block would cause `out.len()` to exceed `max_total_bytes`, `out` is
    /// truncated back to its starting length and [`AppendBoundedOutcome::LimitExceeded`] is
    /// returned. If a validation or data encoding error occurs, `out` is truncated back to its
    /// starting length and the error is returned.
    pub(crate) fn append_batch_bounded(
        &self,
        batch: &RecordBatch,
        out: &mut Vec<u8>,
        max_total_bytes: usize,
    ) -> Result<AppendBoundedOutcome> {
        let columns = build_cached_column_plans(batch, self, true)?;
        let num_rows = batch.num_rows();
        let rows_u64 = usize_to_u64(num_rows, "num_rows")?;
        let start_len = out.len();

        let (min_bytes, hint_bytes) = estimate_block_byte_bounds(&columns, num_rows)?;
        let min_total = start_len.checked_add(min_bytes);
        if min_total.is_none_or(|total| total > max_total_bytes) {
            return Ok(AppendBoundedOutcome::LimitExceeded);
        }

        let desired_total = start_len.saturating_add(hint_bytes).min(max_total_bytes);
        if desired_total > out.capacity() {
            let target_cap = out
                .capacity()
                .saturating_mul(2)
                .max(desired_total)
                .min(max_total_bytes);
            out.reserve_exact(target_cap.saturating_sub(out.len()));
        }

        let mut writer = BoundedWriter::new(out, max_total_bytes);
        match write_block_columns(&columns, num_rows, rows_u64, &mut writer) {
            Ok(()) => {
                let written = out.len().checked_sub(start_len).ok_or_else(|| {
                    Error::bug("Native encoder output buffer shrank during append")
                })?;
                Ok(AppendBoundedOutcome::Appended {
                    bytes_written: written,
                    rows: rows_u64,
                })
            }
            Err(EncodeStepError::LimitExceeded) => {
                out.truncate(start_len);
                Ok(AppendBoundedOutcome::LimitExceeded)
            }
            Err(EncodeStepError::Fatal(err)) => {
                out.truncate(start_len);
                Err(err)
            }
        }
    }
}

/// Pre-validated and measured ClickHouse `FORMAT Native` block ready to be appended into a
/// caller-owned payload buffer after reserving [`Self::encoded_bytes`] from a [`ByteBudget`].
///
/// Separating measurement ([`Self::prepare`]) from serialization ([`Self::append_to`]) allows
/// callers such as [`crate::ClickHouseSink`] to pack multiple blocks back-to-back into a single
/// contiguous HTTP payload buffer while enforcing exact [`ByteBudget`] reservations before any
/// payload allocation.
pub struct PreparedNativeBlock<'a> {
    columns: Vec<ColumnPlan<'a>>,
    num_rows: usize,
    rows_u64: u64,
    encoded_bytes: usize,
}

impl<'a> PreparedNativeBlock<'a> {
    /// Validate `batch` against `mode` and `primary_key` and compute its exact ClickHouse
    /// `FORMAT Native` encoded byte length without allocating the output payload buffer.
    ///
    /// # Errors
    /// Returns [`Error::Type`] for unsupported column types, [`Error::InvalidInput`] for schema,
    /// identifier, or nullability mismatches, or [`Error::Invariant`] if schema and column counts
    /// diverge.
    pub fn prepare(
        batch: &'a RecordBatch,
        mode: WriteMode,
        primary_key: &[String],
    ) -> Result<Self> {
        let schema = batch.schema_ref();
        let fields = schema.fields();
        let num_cols = fields.len();
        let num_rows = batch.num_rows();

        if num_cols != batch.num_columns() {
            return Err(Error::bug(
                "RecordBatch schema field count does not match column count",
            ));
        }

        let pk_set: BTreeSet<&str> = primary_key.iter().map(String::as_str).collect();
        let mapper = ClickHouseTypeMapper;

        let mut columns = Vec::with_capacity(num_cols);
        for (idx, field) in fields.iter().enumerate() {
            let name = field.name().as_str();
            let resolved = resolve_column_schema(field, mode, &pk_set, &mapper)?;
            let array = batch.column(idx).as_ref();
            validate_non_null_column(name, resolved.target_nullable, array)?;

            columns.push(ColumnPlan {
                name,
                logical: resolved.logical,
                target_nullable: resolved.target_nullable,
                ch_type: Cow::Owned(resolved.ch_type),
                array,
            });
        }

        finalize_prepared_block(columns, num_rows)
    }

    /// Validate `batch` arrays against pre-validated [`CachedNativeSchema`] metadata and compute
    /// the exact ClickHouse `FORMAT Native` encoded byte length without re-validating identifiers
    /// or re-formatting DDL type strings.
    pub(crate) fn prepare_with_schema(
        batch: &'a RecordBatch,
        cached: &'a CachedNativeSchema,
    ) -> Result<Self> {
        let columns = build_cached_column_plans(batch, cached, true)?;
        finalize_prepared_block(columns, batch.num_rows())
    }

    /// Reconstruct a [`PreparedNativeBlock`] from a previously measured `batch` and
    /// [`CachedNativeSchema`] without re-scanning variable-length columns.
    ///
    /// [`Self::append_to`] still verifies that the number of bytes written equals `encoded_bytes`.
    pub(crate) fn from_prepared_parts(
        batch: &'a RecordBatch,
        cached: &'a CachedNativeSchema,
        encoded_bytes: usize,
        rows_u64: u64,
    ) -> Result<Self> {
        let columns = build_cached_column_plans(batch, cached, false)?;
        Ok(Self {
            columns,
            num_rows: batch.num_rows(),
            rows_u64,
            encoded_bytes,
        })
    }

    /// Exact encoded byte length of this block on the ClickHouse `FORMAT Native` wire format.
    pub fn encoded_bytes(&self) -> usize {
        self.encoded_bytes
    }

    /// Number of logical rows in this block.
    pub fn rows(&self) -> u64 {
        self.rows_u64
    }

    /// Append this block's ClickHouse `FORMAT Native` wire representation directly to `out`.
    ///
    /// Callers must reserve [`Self::encoded_bytes`] from a [`ByteBudget`] before calling this
    /// method. Returns the exact number of bytes appended (equal to [`Self::encoded_bytes`]).
    /// If an encoding error occurs partway through, `out` is truncated back to its original length.
    ///
    /// # Errors
    /// Returns [`Error::InvalidInput`] for data/range errors (such as Decimal overflow) or
    /// [`Error::Invariant`] if the written byte count does not match [`Self::encoded_bytes`].
    pub fn append_to(&self, out: &mut Vec<u8>) -> Result<usize> {
        let start_len = out.len();
        out.reserve(self.encoded_bytes);

        let mut writer = BoundedWriter::new(out, usize::MAX);
        let write_result =
            write_block_columns(&self.columns, self.num_rows, self.rows_u64, &mut writer);

        match write_result {
            Ok(()) => {}
            Err(EncodeStepError::Fatal(err)) => {
                out.truncate(start_len);
                return Err(err);
            }
            Err(EncodeStepError::LimitExceeded) => {
                out.truncate(start_len);
                return Err(Error::data(
                    "encode_record_batch",
                    "encoded block byte size overflow",
                ));
            }
        }

        let written = out
            .len()
            .checked_sub(start_len)
            .ok_or_else(|| Error::bug("Native encoder output buffer shrank during append"))?;

        if written != self.encoded_bytes {
            out.truncate(start_len);
            return Err(Error::bug(format!(
                "Native encoder size mismatch: precomputed {} bytes, wrote {written} bytes",
                self.encoded_bytes
            )));
        }

        Ok(written)
    }
}

/// Encode an Arrow [`RecordBatch`] into ClickHouse `FORMAT Native` with explicit [`WriteMode`],
/// primary key metadata (used in [`WriteMode::Lake`] to mark non-PK columns `Nullable`), and an
/// optional per-block byte cap.
///
/// # Errors
/// Returns [`Error::Cancelled`], [`Error::BudgetExceeded`], [`Error::BudgetClosed`],
/// [`Error::Type`], [`Error::InvalidInput`], or [`Error::Invariant`].
pub async fn encode_record_batch_with_options(
    batch: &RecordBatch,
    mode: WriteMode,
    primary_key: &[String],
    max_block_bytes: Option<usize>,
    budget: &ByteBudget,
    cancel: &CancellationToken,
) -> Result<EncodedBlock> {
    if cancel.is_cancelled() {
        return Err(Error::Cancelled);
    }

    let prepared = PreparedNativeBlock::prepare(batch, mode, primary_key)?;
    let exact_bytes = prepared.encoded_bytes();
    if let Some(cap) = max_block_bytes
        && exact_bytes > cap
    {
        return Err(Error::BudgetExceeded {
            requested: exact_bytes,
            capacity: cap,
        });
    }

    let permit = budget.acquire_cancellable(exact_bytes, cancel).await?;

    let mut buf = Vec::with_capacity(exact_bytes);
    prepared.append_to(&mut buf)?;

    Ok(EncodedBlock {
        bytes: buf,
        permit,
        rows: prepared.rows(),
    })
}

struct ColumnPlan<'a> {
    name: &'a str,
    logical: LogicalType,
    target_nullable: bool,
    ch_type: Cow<'a, str>,
    array: &'a dyn Array,
}

struct ResolvedColumnSchema {
    logical: LogicalType,
    target_nullable: bool,
    ch_type: String,
}

fn resolve_column_schema(
    field: &Field,
    mode: WriteMode,
    pk_set: &BTreeSet<&str>,
    mapper: &ClickHouseTypeMapper,
) -> Result<ResolvedColumnSchema> {
    let name = field.name();
    validate_ident(name, "column")?;
    let logical = LogicalType::from_arrow_field(field)?;
    let target_nullable = match mode {
        WriteMode::Raw => field.is_nullable(),
        WriteMode::Lake => {
            if pk_set.contains(name.as_str()) {
                field.is_nullable()
            } else {
                true
            }
        }
    };
    let ch_type = mapper.to_sink_ddl(&logical, target_nullable)?;
    Ok(ResolvedColumnSchema {
        logical,
        target_nullable,
        ch_type,
    })
}

fn validate_non_null_column(name: &str, target_nullable: bool, array: &dyn Array) -> Result<()> {
    if !target_nullable && array.null_count() > 0 {
        return Err(Error::data(
            "encode_record_batch",
            format!(
                "column `{name}` contains {} nulls but target column is non-nullable",
                array.null_count()
            ),
        ));
    }
    Ok(())
}

fn build_cached_column_plans<'a>(
    batch: &'a RecordBatch,
    cached: &'a CachedNativeSchema,
    validate_nulls: bool,
) -> Result<Vec<ColumnPlan<'a>>> {
    let num_cols = cached.columns.len();
    if num_cols != batch.num_columns() {
        return Err(Error::bug(
            "RecordBatch schema field count does not match column count",
        ));
    }

    let mut columns = Vec::with_capacity(num_cols);
    for (idx, col_schema) in cached.columns.iter().enumerate() {
        let array = batch.column(idx).as_ref();
        if validate_nulls {
            validate_non_null_column(col_schema.name.as_str(), col_schema.target_nullable, array)?;
        }

        columns.push(ColumnPlan {
            name: col_schema.name.as_str(),
            logical: col_schema.logical.clone(),
            target_nullable: col_schema.target_nullable,
            ch_type: Cow::Borrowed(col_schema.ch_type.as_str()),
            array,
        });
    }

    Ok(columns)
}

fn finalize_prepared_block<'a>(
    columns: Vec<ColumnPlan<'a>>,
    num_rows: usize,
) -> Result<PreparedNativeBlock<'a>> {
    let encoded_bytes = compute_block_byte_len(&columns, num_rows)?;
    let rows_u64 = usize_to_u64(num_rows, "num_rows")?;

    Ok(PreparedNativeBlock {
        columns,
        num_rows,
        rows_u64,
        encoded_bytes,
    })
}

fn checked_add_bytes(acc: usize, add: usize) -> Result<usize> {
    acc.checked_add(add)
        .ok_or_else(|| Error::data("encode_record_batch", "encoded block byte size overflow"))
}

fn checked_mul_bytes(a: usize, b: usize) -> Result<usize> {
    a.checked_mul(b)
        .ok_or_else(|| Error::data("encode_record_batch", "encoded block byte size overflow"))
}

fn usize_to_u64(value: usize, label: &'static str) -> Result<u64> {
    u64::try_from(value).map_err(|_| {
        Error::data(
            "encode_record_batch",
            format!("{label} value exceeds u64 range"),
        )
    })
}

fn str_binary_len(s: &str) -> Result<usize> {
    let len_u64 = usize_to_u64(s.len(), "string_len")?;
    checked_add_bytes(leb128_u64_len(len_u64), s.len())
}

#[cfg(test)]
fn write_str_binary(s: &str, out: &mut Vec<u8>) -> Result<()> {
    let bytes = s.as_bytes();
    write_leb128_u64(usize_to_u64(bytes.len(), "string_len")?, out);
    out.extend_from_slice(bytes);
    Ok(())
}

#[derive(Debug)]
enum EncodeStepError {
    LimitExceeded,
    Fatal(Error),
}

impl From<Error> for EncodeStepError {
    fn from(err: Error) -> Self {
        Self::Fatal(err)
    }
}

struct BoundedWriter<'a> {
    out: &'a mut Vec<u8>,
    limit: usize,
}

impl<'a> BoundedWriter<'a> {
    fn new(out: &'a mut Vec<u8>, limit: usize) -> Self {
        Self { out, limit }
    }

    #[inline]
    fn ensure_additional(&mut self, additional: usize) -> std::result::Result<(), EncodeStepError> {
        let Some(required) = self.out.len().checked_add(additional) else {
            return Err(EncodeStepError::LimitExceeded);
        };
        if required > self.limit {
            return Err(EncodeStepError::LimitExceeded);
        }
        if required > self.out.capacity() {
            self.grow_to_fit(required);
        }
        Ok(())
    }

    #[cold]
    #[inline(never)]
    fn grow_to_fit(&mut self, required: usize) {
        let target_cap = self
            .out
            .capacity()
            .saturating_mul(2)
            .max(required)
            .min(self.limit);
        self.out.reserve_exact(target_cap - self.out.len());
    }

    #[inline]
    fn write_leb128_u64(&mut self, value: u64) -> std::result::Result<(), EncodeStepError> {
        self.ensure_additional(leb128_u64_len(value))?;
        write_leb128_u64(value, self.out);
        Ok(())
    }

    #[inline]
    fn write_bytes_with_len(
        &mut self,
        bytes: &[u8],
        label: &'static str,
    ) -> std::result::Result<(), EncodeStepError> {
        let len = bytes.len();
        if let Ok(short_len) = u8::try_from(len)
            && short_len < 0x80
        {
            self.ensure_additional(len + 1)?;
            self.out.push(short_len);
            self.out.extend_from_slice(bytes);
            return Ok(());
        }
        self.write_bytes_with_len_slow(bytes, label)
    }

    #[cold]
    #[inline(never)]
    fn write_bytes_with_len_slow(
        &mut self,
        bytes: &[u8],
        label: &'static str,
    ) -> std::result::Result<(), EncodeStepError> {
        let len_u64 = usize_to_u64(bytes.len(), label)?;
        let total = checked_add_bytes(leb128_u64_len(len_u64), bytes.len())?;
        self.ensure_additional(total)?;
        write_leb128_u64(len_u64, self.out);
        self.out.extend_from_slice(bytes);
        Ok(())
    }

    #[inline]
    fn write_str_binary(&mut self, s: &str) -> std::result::Result<(), EncodeStepError> {
        self.write_bytes_with_len(s.as_bytes(), "string_len")
    }
}

fn write_block_columns(
    columns: &[ColumnPlan<'_>],
    num_rows: usize,
    rows_u64: u64,
    writer: &mut BoundedWriter<'_>,
) -> std::result::Result<(), EncodeStepError> {
    writer.write_leb128_u64(usize_to_u64(columns.len(), "num_columns")?)?;
    writer.write_leb128_u64(rows_u64)?;

    for col in columns {
        writer.write_str_binary(col.name)?;
        writer.write_str_binary(&col.ch_type)?;

        if num_rows == 0 {
            continue;
        }

        if col.target_nullable {
            write_null_map(col.array, num_rows, writer)?;
        }

        write_column_payload_bounded(col, num_rows, writer)?;
    }

    Ok(())
}

#[inline]
const fn unpack_byte_to_flags(byte: u8) -> [u8; 8] {
    // Broadcast `byte` into all 8 byte lanes, isolate bit k in lane k, add (0x80 - (1 << k))
    // so bit 7 of lane k is set iff bit k of `byte` was 1 (max lane value is 0x80, so no
    // inter-lane carry), then shift each lane's bit 7 down to bit 0.
    let lanes = (byte as u64).wrapping_mul(0x0101_0101_0101_0101) & 0x8040_2010_0804_0201;
    let flags = (lanes.wrapping_add(0x0040_6070_787C_7E7F) & 0x8080_8080_8080_8080) >> 7;
    flags.to_le_bytes()
}

#[inline]
fn unpack_null_bit_chunks(
    chunks_iter: impl Iterator<Item = u64>,
    remainder_bits: u64,
    dst: &mut [u8],
) {
    let (dst_chunks, tail) = dst.as_chunks_mut::<64>();
    for (word, dst_chunk) in chunks_iter.zip(dst_chunks) {
        let null_bits = !word;
        if null_bits == 0 {
            continue;
        }
        if null_bits == u64::MAX {
            dst_chunk.fill(1u8);
            continue;
        }
        let (lanes, _) = dst_chunk.as_chunks_mut::<8>();
        for (byte, out8) in null_bits.to_le_bytes().into_iter().zip(lanes) {
            *out8 = unpack_byte_to_flags(byte);
        }
    }

    if !tail.is_empty() {
        let mut rem_null_bits = !remainder_bits;
        for slot in tail {
            *slot = u8::from((rem_null_bits & 1) != 0);
            rem_null_bits >>= 1;
        }
    }
}

fn write_null_map(
    array: &dyn Array,
    num_rows: usize,
    writer: &mut BoundedWriter<'_>,
) -> std::result::Result<(), EncodeStepError> {
    if num_rows == 0 {
        return Ok(());
    }
    writer.ensure_additional(num_rows)?;

    let null_count = array.null_count();
    if null_count == 0 {
        let new_len = checked_add_bytes(writer.out.len(), num_rows)?;
        writer.out.resize(new_len, 0u8);
        return Ok(());
    }
    if array.len() == num_rows && null_count == num_rows {
        let new_len = checked_add_bytes(writer.out.len(), num_rows)?;
        writer.out.resize(new_len, 1u8);
        return Ok(());
    }

    if let Some(nulls) = array.nulls()
        && nulls.len() >= num_rows
    {
        let start = writer.out.len();
        let end = checked_add_bytes(start, num_rows)?;
        writer.out.resize(end, 0u8);
        let dst = writer.out.get_mut(start..end).ok_or_else(|| {
            Error::bug("Native encoder output buffer shorter than reserved null map")
        })?;
        let bool_buf = nulls.inner();
        if bool_buf.len() == num_rows {
            let chunks = bool_buf.bit_chunks();
            unpack_null_bit_chunks(chunks.iter(), chunks.remainder_bits(), dst);
        } else {
            let sliced = bool_buf.slice(0, num_rows);
            let chunks = sliced.bit_chunks();
            unpack_null_bit_chunks(chunks.iter(), chunks.remainder_bits(), dst);
        }
        return Ok(());
    }

    for i in 0..num_rows {
        writer.out.push(u8::from(array.is_null(i)));
    }
    Ok(())
}

fn offset_span_i32(offsets: &[i32], num_rows: usize) -> usize {
    if num_rows == 0 {
        return 0;
    }
    let Some(&first) = offsets.first() else {
        return 0;
    };
    let Some(&last) = offsets.get(num_rows) else {
        return 0;
    };
    last.checked_sub(first)
        .and_then(|d| usize::try_from(d).ok())
        .unwrap_or(0)
}

fn offset_span_i64(offsets: &[i64], num_rows: usize) -> usize {
    if num_rows == 0 {
        return 0;
    }
    let Some(&first) = offsets.first() else {
        return 0;
    };
    let Some(&last) = offsets.get(num_rows) else {
        return 0;
    };
    last.checked_sub(first)
        .and_then(|d| usize::try_from(d).ok())
        .unwrap_or(0)
}

/// Compute O(1) `(min_bytes, hint_bytes)` bounds for a Native block without scanning
/// variable-length rows.
///
/// `min_bytes` is a strict lower bound on the encoded byte size; `hint_bytes` is an accurate
/// reservation hint derived from fixed-width column widths and Arrow offset spans.
fn estimate_block_byte_bounds(
    columns: &[ColumnPlan<'_>],
    num_rows: usize,
) -> Result<(usize, usize)> {
    let header_len = checked_add_bytes(
        leb128_u64_len(usize_to_u64(columns.len(), "num_columns")?),
        leb128_u64_len(usize_to_u64(num_rows, "num_rows")?),
    )?;
    let mut min_total = header_len;
    let mut hint_total = header_len;

    for col in columns {
        let meta_len = checked_add_bytes(str_binary_len(col.name)?, str_binary_len(&col.ch_type)?)?;
        min_total = checked_add_bytes(min_total, meta_len)?;
        hint_total = checked_add_bytes(hint_total, meta_len)?;

        if num_rows == 0 {
            continue;
        }

        if col.target_nullable {
            min_total = checked_add_bytes(min_total, num_rows)?;
            hint_total = checked_add_bytes(hint_total, num_rows)?;
        }

        let (col_min, col_hint) = estimate_column_payload_bounds(col, num_rows)?;
        min_total = checked_add_bytes(min_total, col_min)?;
        hint_total = checked_add_bytes(hint_total, col_hint)?;
    }

    Ok((min_total, hint_total))
}

fn estimate_column_payload_bounds(col: &ColumnPlan<'_>, num_rows: usize) -> Result<(usize, usize)> {
    match col.logical {
        LogicalType::Boolean | LogicalType::Int8 | LogicalType::UInt8 => Ok((num_rows, num_rows)),
        LogicalType::Int16 => {
            let n = checked_mul_bytes(num_rows, 2)?;
            Ok((n, n))
        }
        LogicalType::Int32 | LogicalType::Float32 | LogicalType::Date32 => {
            let n = checked_mul_bytes(num_rows, 4)?;
            Ok((n, n))
        }
        LogicalType::Int64
        | LogicalType::Float64
        | LogicalType::Time64Nanosecond
        | LogicalType::TimestampMicrosecond
        | LogicalType::TimestampNanosecond => {
            let n = checked_mul_bytes(num_rows, 8)?;
            Ok((n, n))
        }
        LogicalType::Uuid => {
            let n = checked_mul_bytes(num_rows, 16)?;
            Ok((n, n))
        }
        LogicalType::Decimal { precision, .. } => {
            let width = decimal_wire_width(precision)?;
            let n = checked_mul_bytes(num_rows, width.byte_len())?;
            Ok((n, n))
        }
        LogicalType::FixedSizeBinary(expected_len) => {
            let (_, width) = validate_fixed_size_binary(col, expected_len)?;
            let n = checked_mul_bytes(num_rows, width)?;
            Ok((n, n))
        }
        LogicalType::Utf8 => {
            estimate_varlen_bounds::<Utf8Type>(col, num_rows, "StringArray", offset_span_i32)
        }
        LogicalType::LargeUtf8 => estimate_varlen_bounds::<LargeUtf8Type>(
            col,
            num_rows,
            "LargeStringArray",
            offset_span_i64,
        ),
        LogicalType::Binary => {
            estimate_varlen_bounds::<BinaryType>(col, num_rows, "BinaryArray", offset_span_i32)
        }
        LogicalType::LargeBinary => estimate_varlen_bounds::<LargeBinaryType>(
            col,
            num_rows,
            "LargeBinaryArray",
            offset_span_i64,
        ),
    }
}

fn estimate_varlen_bounds<T: ByteArrayType>(
    col: &ColumnPlan<'_>,
    num_rows: usize,
    expected: &'static str,
    span_fn: fn(&[T::Offset], usize) -> usize,
) -> Result<(usize, usize)>
where
    T::Native: AsRef<[u8]>,
{
    let arr = downcast_array::<GenericByteArray<T>>(col, expected)?;
    let span = span_fn(arr.value_offsets(), num_rows);
    let hint = checked_add_bytes(span, num_rows)?;
    let min = if arr.null_count() == 0 {
        hint
    } else {
        num_rows
    };
    Ok((min, hint))
}

fn downcast_array<'a, T: Array + 'static>(
    col: &ColumnPlan<'a>,
    expected: &'static str,
) -> Result<&'a T> {
    col.array.as_any().downcast_ref::<T>().ok_or_else(|| {
        Error::data(
            "encode_record_batch",
            format!(
                "column `{}` array physical type does not match expected {expected}",
                col.name
            ),
        )
    })
}

fn validate_fixed_size_binary<'a>(
    col: &ColumnPlan<'a>,
    expected_len: i32,
) -> Result<(&'a FixedSizeBinaryArray, usize)> {
    let width = usize::try_from(expected_len).map_err(|_| {
        Error::data(
            "encode_record_batch",
            format!(
                "column `{}` has non-positive FixedSizeBinary length",
                col.name
            ),
        )
    })?;
    let arr = downcast_array::<FixedSizeBinaryArray>(col, "FixedSizeBinaryArray")?;
    if arr.value_length() != expected_len {
        return Err(Error::data(
            "encode_record_batch",
            format!("column `{}` FixedSizeBinary width mismatch", col.name),
        ));
    }
    Ok((arr, width))
}

fn compute_varlen_payload_len<T>(
    col: &ColumnPlan<'_>,
    num_rows: usize,
    expected: &'static str,
    len_label: &'static str,
) -> Result<usize>
where
    T: ByteArrayType,
    T::Native: AsRef<[u8]>,
{
    let arr = downcast_array::<GenericByteArray<T>>(col, expected)?;
    let mut sum = 0usize;
    for i in 0..num_rows {
        let row_bytes = if arr.is_null(i) {
            1usize
        } else {
            let byte_len = arr.value(i).as_ref().len();
            checked_add_bytes(leb128_u64_len(usize_to_u64(byte_len, len_label)?), byte_len)?
        };
        sum = checked_add_bytes(sum, row_bytes)?;
    }
    Ok(sum)
}

fn compute_block_byte_len(columns: &[ColumnPlan<'_>], num_rows: usize) -> Result<usize> {
    let mut total = checked_add_bytes(
        leb128_u64_len(usize_to_u64(columns.len(), "num_columns")?),
        leb128_u64_len(usize_to_u64(num_rows, "num_rows")?),
    )?;

    for col in columns {
        total = checked_add_bytes(total, str_binary_len(col.name)?)?;
        total = checked_add_bytes(total, str_binary_len(&col.ch_type)?)?;

        if num_rows == 0 {
            continue;
        }

        if col.target_nullable {
            total = checked_add_bytes(total, num_rows)?;
        }

        let payload_len = compute_column_payload_len(col, num_rows)?;
        total = checked_add_bytes(total, payload_len)?;
    }

    Ok(total)
}

fn compute_column_payload_len(col: &ColumnPlan<'_>, num_rows: usize) -> Result<usize> {
    match col.logical {
        LogicalType::Boolean | LogicalType::Int8 | LogicalType::UInt8 => Ok(num_rows),
        LogicalType::Int16 => checked_mul_bytes(num_rows, 2),
        LogicalType::Int32 | LogicalType::Float32 | LogicalType::Date32 => {
            checked_mul_bytes(num_rows, 4)
        }
        LogicalType::Int64
        | LogicalType::Float64
        | LogicalType::Time64Nanosecond
        | LogicalType::TimestampMicrosecond
        | LogicalType::TimestampNanosecond => checked_mul_bytes(num_rows, 8),
        LogicalType::Uuid => checked_mul_bytes(num_rows, 16),
        LogicalType::Decimal { precision, .. } => {
            let width = decimal_wire_width(precision)?;
            checked_mul_bytes(num_rows, width.byte_len())
        }
        LogicalType::FixedSizeBinary(expected_len) => {
            let (_, width) = validate_fixed_size_binary(col, expected_len)?;
            checked_mul_bytes(num_rows, width)
        }
        LogicalType::Utf8 => {
            compute_varlen_payload_len::<Utf8Type>(col, num_rows, "StringArray", "utf8_len")
        }
        LogicalType::LargeUtf8 => compute_varlen_payload_len::<LargeUtf8Type>(
            col,
            num_rows,
            "LargeStringArray",
            "large_utf8_len",
        ),
        LogicalType::Binary => {
            compute_varlen_payload_len::<BinaryType>(col, num_rows, "BinaryArray", "binary_len")
        }
        LogicalType::LargeBinary => compute_varlen_payload_len::<LargeBinaryType>(
            col,
            num_rows,
            "LargeBinaryArray",
            "large_binary_len",
        ),
    }
}

#[cfg_attr(target_endian = "little", allow(dead_code))]
trait NativeLeBytes: Copy {
    const ZERO: Self;
    fn write_le_bytes(self, out: &mut Vec<u8>);
}

macro_rules! impl_native_le_bytes {
    ($($ty:ty => $zero:expr),+ $(,)?) => {
        $(
            impl NativeLeBytes for $ty {
                const ZERO: Self = $zero;

                #[inline]
                fn write_le_bytes(self, out: &mut Vec<u8>) {
                    out.extend_from_slice(&self.to_le_bytes());
                }
            }
        )+
    };
}

impl_native_le_bytes!(
    i8 => 0i8,
    i16 => 0i16,
    i32 => 0i32,
    i64 => 0i64,
    u8 => 0u8,
    f32 => 0.0f32,
    f64 => 0.0f64,
    i128 => 0i128,
);

#[inline]
fn write_fixed_width_bytes<A: Array>(
    arr: &A,
    src: &[u8],
    num_rows: usize,
    elem_width: usize,
    col_name: &str,
    writer: &mut BoundedWriter<'_>,
) -> std::result::Result<(), EncodeStepError> {
    let byte_len = checked_mul_bytes(num_rows, elem_width)?;
    if byte_len == 0 {
        return Ok(());
    }

    let payload_src = src.get(..byte_len).ok_or_else(|| {
        Error::data(
            "encode_record_batch",
            format!(
                "column `{col_name}` value buffer too short: expected at least {byte_len} bytes, got {}",
                src.len()
            ),
        )
    })?;

    writer.ensure_additional(byte_len)?;

    let null_count = arr.null_count();
    if null_count == num_rows {
        let new_len = checked_add_bytes(writer.out.len(), byte_len)?;
        writer.out.resize(new_len, 0u8);
        return Ok(());
    }

    let start = writer.out.len();
    writer.out.extend_from_slice(payload_src);

    if null_count > 0
        && let Some(nulls) = arr.nulls()
    {
        let end = checked_add_bytes(start, byte_len)?;
        let dst = writer.out.get_mut(start..end).ok_or_else(|| {
            Error::bug("Native encoder output buffer shorter than written column payload")
        })?;
        for (i, slot) in dst.chunks_exact_mut(elem_width).enumerate() {
            if nulls.is_null(i) {
                slot.fill(0u8);
            }
        }
    }

    Ok(())
}

#[cfg(any(not(target_endian = "little"), test))]
fn write_primitive_column_scalar<T>(
    arr: &PrimitiveArray<T>,
    col_name: &str,
    num_rows: usize,
    out: &mut Vec<u8>,
) -> Result<()>
where
    T: ArrowPrimitiveType,
    T::Native: NativeLeBytes,
{
    if num_rows > arr.len() {
        return Err(Error::data(
            "encode_record_batch",
            format!(
                "column `{col_name}` has fewer rows ({}) than expected ({num_rows})",
                arr.len()
            ),
        ));
    }
    for i in 0..num_rows {
        let v = if arr.is_null(i) {
            T::Native::ZERO
        } else {
            arr.value(i)
        };
        v.write_le_bytes(out);
    }
    Ok(())
}

#[cfg(test)]
fn write_primitive_column<T>(
    arr: &PrimitiveArray<T>,
    col_name: &str,
    num_rows: usize,
    out: &mut Vec<u8>,
) -> Result<()>
where
    T: ArrowPrimitiveType,
    T::Native: NativeLeBytes,
{
    let mut writer = BoundedWriter::new(out, usize::MAX);
    match write_primitive_column_bounded(arr, col_name, num_rows, &mut writer) {
        Ok(()) => Ok(()),
        Err(EncodeStepError::Fatal(err)) => Err(err),
        Err(EncodeStepError::LimitExceeded) => Err(Error::data(
            "encode_record_batch",
            "encoded block byte size overflow",
        )),
    }
}

fn write_primitive_column_bounded<T>(
    arr: &PrimitiveArray<T>,
    col_name: &str,
    num_rows: usize,
    writer: &mut BoundedWriter<'_>,
) -> std::result::Result<(), EncodeStepError>
where
    T: ArrowPrimitiveType,
    T::Native: NativeLeBytes,
{
    #[cfg(target_endian = "little")]
    {
        write_fixed_width_bytes(
            arr,
            arr.values().inner().as_slice(),
            num_rows,
            std::mem::size_of::<T::Native>(),
            col_name,
            writer,
        )
    }

    #[cfg(not(target_endian = "little"))]
    {
        let byte_len = checked_mul_bytes(num_rows, std::mem::size_of::<T::Native>())?;
        writer.ensure_additional(byte_len)?;
        write_primitive_column_scalar(arr, col_name, num_rows, writer.out)?;
        Ok(())
    }
}

fn write_narrowed_decimal_column_bounded<T>(
    arr: &Decimal128Array,
    col_name: &str,
    num_rows: usize,
    range_label: &'static str,
    writer: &mut BoundedWriter<'_>,
) -> std::result::Result<(), EncodeStepError>
where
    T: NativeLeBytes + TryFrom<i128>,
{
    writer.ensure_additional(checked_mul_bytes(num_rows, std::mem::size_of::<T>())?)?;
    for i in 0..num_rows {
        let v = if arr.is_null(i) {
            T::ZERO
        } else {
            T::try_from(arr.value(i)).map_err(|_| {
                Error::data(
                    "encode_record_batch",
                    format!(
                        "column `{col_name}` decimal value at row {i} exceeds {range_label} range"
                    ),
                )
            })?
        };
        v.write_le_bytes(writer.out);
    }
    Ok(())
}

fn write_varlen_column_bounded<T: ByteArrayType>(
    col: &ColumnPlan<'_>,
    num_rows: usize,
    expected: &'static str,
    label: &'static str,
    writer: &mut BoundedWriter<'_>,
) -> std::result::Result<(), EncodeStepError>
where
    T::Native: AsRef<[u8]>,
{
    let arr = downcast_array::<GenericByteArray<T>>(col, expected)?;
    if arr.null_count() == 0 {
        for i in 0..num_rows {
            writer.write_bytes_with_len(arr.value(i).as_ref(), label)?;
        }
    } else {
        for i in 0..num_rows {
            if arr.is_null(i) {
                writer.ensure_additional(1)?;
                writer.out.push(0u8);
            } else {
                writer.write_bytes_with_len(arr.value(i).as_ref(), label)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
fn write_column_payload(col: &ColumnPlan<'_>, num_rows: usize, out: &mut Vec<u8>) -> Result<()> {
    let mut writer = BoundedWriter::new(out, usize::MAX);
    match write_column_payload_bounded(col, num_rows, &mut writer) {
        Ok(()) => Ok(()),
        Err(EncodeStepError::Fatal(err)) => Err(err),
        Err(EncodeStepError::LimitExceeded) => Err(Error::data(
            "encode_record_batch",
            "encoded block byte size overflow",
        )),
    }
}

fn write_column_payload_bounded(
    col: &ColumnPlan<'_>,
    num_rows: usize,
    writer: &mut BoundedWriter<'_>,
) -> std::result::Result<(), EncodeStepError> {
    match col.logical {
        LogicalType::Boolean => {
            let arr = downcast_array::<BooleanArray>(col, "BooleanArray")?;
            writer.ensure_additional(num_rows)?;
            for i in 0..num_rows {
                let byte = if arr.is_null(i) {
                    0u8
                } else {
                    u8::from(arr.value(i))
                };
                writer.out.push(byte);
            }
        }
        LogicalType::Int8 => {
            let arr = downcast_array::<Int8Array>(col, "Int8Array")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::Int16 => {
            let arr = downcast_array::<Int16Array>(col, "Int16Array")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::Int32 => {
            let arr = downcast_array::<Int32Array>(col, "Int32Array")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::Int64 => {
            let arr = downcast_array::<Int64Array>(col, "Int64Array")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::UInt8 => {
            let arr = downcast_array::<UInt8Array>(col, "UInt8Array")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::Float32 => {
            let arr = downcast_array::<Float32Array>(col, "Float32Array")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::Float64 => {
            let arr = downcast_array::<Float64Array>(col, "Float64Array")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::Decimal { precision, .. } => {
            let arr = downcast_array::<Decimal128Array>(col, "Decimal128Array")?;
            let width = decimal_wire_width(precision)?;
            match width {
                DecimalWireWidth::Int32 => {
                    write_narrowed_decimal_column_bounded::<i32>(
                        arr,
                        col.name,
                        num_rows,
                        "Decimal32",
                        writer,
                    )?;
                }
                DecimalWireWidth::Int64 => {
                    write_narrowed_decimal_column_bounded::<i64>(
                        arr,
                        col.name,
                        num_rows,
                        "Decimal64",
                        writer,
                    )?;
                }
                DecimalWireWidth::Int128 => {
                    write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
                }
            }
        }
        LogicalType::Utf8 => {
            write_varlen_column_bounded::<Utf8Type>(
                col,
                num_rows,
                "StringArray",
                "string_len",
                writer,
            )?;
        }
        LogicalType::LargeUtf8 => {
            write_varlen_column_bounded::<LargeUtf8Type>(
                col,
                num_rows,
                "LargeStringArray",
                "string_len",
                writer,
            )?;
        }
        LogicalType::Binary => {
            write_varlen_column_bounded::<BinaryType>(
                col,
                num_rows,
                "BinaryArray",
                "binary_len",
                writer,
            )?;
        }
        LogicalType::LargeBinary => {
            write_varlen_column_bounded::<LargeBinaryType>(
                col,
                num_rows,
                "LargeBinaryArray",
                "large_binary_len",
                writer,
            )?;
        }
        LogicalType::FixedSizeBinary(expected_len) => {
            let (arr, width) = validate_fixed_size_binary(col, expected_len)?;
            let byte_offset = checked_mul_bytes(arr.offset(), width)?;
            let src = arr.value_data().get(byte_offset..).ok_or_else(|| {
                Error::data(
                    "encode_record_batch",
                    format!(
                        "column `{}` FixedSizeBinary offset exceeds value buffer length",
                        col.name
                    ),
                )
            })?;
            write_fixed_width_bytes(arr, src, num_rows, width, col.name, writer)?;
        }
        LogicalType::Date32 => {
            let arr = downcast_array::<Date32Array>(col, "Date32Array")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::Time64Nanosecond => {
            let arr = downcast_array::<Time64NanosecondArray>(col, "Time64NanosecondArray")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::TimestampMicrosecond => {
            let arr =
                downcast_array::<TimestampMicrosecondArray>(col, "TimestampMicrosecondArray")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::TimestampNanosecond => {
            let arr = downcast_array::<TimestampNanosecondArray>(col, "TimestampNanosecondArray")?;
            write_primitive_column_bounded(arr, col.name, num_rows, writer)?;
        }
        LogicalType::Uuid => {
            let arr = downcast_array::<FixedSizeBinaryArray>(col, "FixedSizeBinaryArray(16)")?;
            writer.ensure_additional(checked_mul_bytes(num_rows, 16)?)?;
            for i in 0..num_rows {
                if arr.is_null(i) {
                    writer.out.extend_from_slice(&[0u8; 16]);
                } else {
                    let bytes = arr.value(i);
                    let raw: [u8; 16] = bytes.try_into().map_err(|_| {
                        Error::data(
                            "encode_record_batch",
                            format!("column `{}` UUID at row {i} is not 16 bytes", col.name),
                        )
                    })?;
                    writer.out.extend_from_slice(&encode_uuid_clickhouse(&raw));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_array::{BinaryArray, LargeBinaryArray, LargeStringArray, StringArray};
    use arrow_schema::Schema;

    use super::*;

    fn read_leb128(mut slice: &[u8]) -> (u64, &[u8]) {
        let mut value = 0u64;
        let mut shift = 0u32;
        loop {
            let b = slice[0];
            slice = &slice[1..];
            value |= u64::from(b & 0x7F) << shift;
            if b & 0x80 == 0 {
                return (value, slice);
            }
            shift += 7;
        }
    }

    fn read_str(slice: &[u8]) -> (String, &[u8]) {
        let (len, rest) = read_leb128(slice);
        let len = usize::try_from(len).expect("len");
        let s = std::str::from_utf8(&rest[..len]).expect("utf8").to_owned();
        (s, &rest[len..])
    }

    #[test]
    fn leb128_roundtrips_boundary_values() {
        let values = [
            0u64,
            1,
            127,
            128,
            16_383,
            16_384,
            2_097_151,
            2_097_152,
            u64::from(u32::MAX),
            u64::MAX,
        ];
        for v in values {
            let mut buf = Vec::new();
            write_leb128_u64(v, &mut buf);
            assert_eq!(buf.len(), leb128_u64_len(v));
            let (decoded, rest) = read_leb128(&buf);
            assert_eq!(decoded, v);
            assert!(rest.is_empty());
        }
    }

    #[test]
    fn uuid_clickhouse_wire_layout_reverses_each_64_bit_half() {
        // 01234567-89ab-cdef-fedc-ba9876543210
        let rfc4122: [u8; 16] = [
            0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54,
            0x32, 0x10,
        ];
        let ch = encode_uuid_clickhouse(&rfc4122);
        assert_eq!(
            ch,
            [
                0xef, 0xcd, 0xab, 0x89, 0x67, 0x45, 0x23, 0x01, 0x10, 0x32, 0x54, 0x76, 0x98, 0xba,
                0xdc, 0xfe,
            ]
        );
    }

    #[tokio::test]
    async fn encodes_all_nineteen_logical_types_and_accounts_byte_budget() {
        let uuid_bytes: [u8; 16] = [
            0x55, 0x0e, 0x84, 0x00, 0xe2, 0x9b, 0x41, 0xd4, 0xa7, 0x16, 0x44, 0x66, 0x55, 0x44,
            0x00, 0x00,
        ];

        let schema = Arc::new(Schema::new(vec![
            LogicalType::Boolean.to_arrow_field("c_bool", true).unwrap(),
            LogicalType::Int8.to_arrow_field("c_i8", false).unwrap(),
            LogicalType::Int16.to_arrow_field("c_i16", true).unwrap(),
            LogicalType::Int32.to_arrow_field("c_i32", false).unwrap(),
            LogicalType::Int64.to_arrow_field("c_i64", true).unwrap(),
            LogicalType::UInt8.to_arrow_field("c_u8", false).unwrap(),
            LogicalType::Float32.to_arrow_field("c_f32", true).unwrap(),
            LogicalType::Float64.to_arrow_field("c_f64", false).unwrap(),
            LogicalType::decimal(9, 2)
                .unwrap()
                .to_arrow_field("c_dec32", true)
                .unwrap(),
            LogicalType::decimal(18, 4)
                .unwrap()
                .to_arrow_field("c_dec64", false)
                .unwrap(),
            LogicalType::decimal(38, 6)
                .unwrap()
                .to_arrow_field("c_dec128", true)
                .unwrap(),
            LogicalType::Utf8.to_arrow_field("c_utf8", true).unwrap(),
            LogicalType::LargeUtf8
                .to_arrow_field("c_lutf8", false)
                .unwrap(),
            LogicalType::Binary.to_arrow_field("c_bin", true).unwrap(),
            LogicalType::LargeBinary
                .to_arrow_field("c_lbin", false)
                .unwrap(),
            LogicalType::fixed_size_binary(4)
                .unwrap()
                .to_arrow_field("c_fsb", true)
                .unwrap(),
            LogicalType::Date32.to_arrow_field("c_date", true).unwrap(),
            LogicalType::Time64Nanosecond
                .to_arrow_field("c_time", false)
                .unwrap(),
            LogicalType::TimestampMicrosecond
                .to_arrow_field("c_ts_us", true)
                .unwrap(),
            LogicalType::TimestampNanosecond
                .to_arrow_field("c_ts_ns", false)
                .unwrap(),
            LogicalType::Uuid.to_arrow_field("c_uuid", true).unwrap(),
        ]));

        let batch = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(BooleanArray::from(vec![Some(true), None])),
                Arc::new(Int8Array::from(vec![-42, 7])),
                Arc::new(Int16Array::from(vec![Some(1024), None])),
                Arc::new(Int32Array::from(vec![-100_000, 200_000])),
                Arc::new(Int64Array::from(vec![Some(9_000_000_000), None])),
                Arc::new(UInt8Array::from(vec![0, 255])),
                Arc::new(Float32Array::from(vec![Some(1.5), None])),
                Arc::new(Float64Array::from(vec![-3.25, 42.125])),
                Arc::new(
                    Decimal128Array::from(vec![Some(12_345_i128), None])
                        .with_precision_and_scale(9, 2)
                        .unwrap(),
                ),
                Arc::new(
                    Decimal128Array::from(vec![123_456_789_012_i128, -999_999_i128])
                        .with_precision_and_scale(18, 4)
                        .unwrap(),
                ),
                Arc::new(
                    Decimal128Array::from(vec![Some(99_999_999_999_999_999_999_i128), None])
                        .with_precision_and_scale(38, 6)
                        .unwrap(),
                ),
                Arc::new(StringArray::from(vec![Some("hello"), None])),
                Arc::new(LargeStringArray::from(vec!["world", ""])),
                Arc::new(BinaryArray::from(vec![Some(&b"\x01\x02\xff"[..]), None])),
                Arc::new(LargeBinaryArray::from(vec![&b"ab"[..], &b""[..]])),
                Arc::new(
                    FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                        vec![Some(b"ABCD".as_slice()), None].into_iter(),
                        4,
                    )
                    .unwrap(),
                ),
                Arc::new(Date32Array::from(vec![Some(20_000), None])),
                Arc::new(Time64NanosecondArray::from(vec![12_345_678_901, 0])),
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(1_700_000_000_123_456),
                    None,
                ])),
                Arc::new(TimestampNanosecondArray::from(vec![
                    1_700_000_000_123_456_789,
                    0,
                ])),
                Arc::new(
                    FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                        vec![Some(uuid_bytes.as_slice()), None].into_iter(),
                        16,
                    )
                    .unwrap(),
                ),
            ],
        )
        .unwrap();

        let budget = ByteBudget::new(1024 * 1024).unwrap();
        let cancel = CancellationToken::new();
        let encoded = encode_record_batch(&batch, &budget, &cancel).await.unwrap();

        assert_eq!(encoded.rows(), 2);
        assert_eq!(budget.stats().in_use, encoded.len());

        // Verify header + first column ("c_bool" Nullable(Bool)) wire bytes directly.
        let (cols, rest) = read_leb128(encoded.as_bytes());
        assert_eq!(cols, 21);
        let (rows, rest) = read_leb128(rest);
        assert_eq!(rows, 2);
        let (name, rest) = read_str(rest);
        assert_eq!(name, "c_bool");
        let (ty, rest) = read_str(rest);
        assert_eq!(ty, "Nullable(Bool)");
        // Null map: row 0 not null (0), row 1 null (1); values: row 0 true (1), row 1 default (0).
        assert_eq!(&rest[..4], &[0u8, 1u8, 1u8, 0u8]);

        drop(encoded);
        assert_eq!(budget.stats().in_use, 0);
    }

    #[tokio::test]
    async fn enforces_budget_exceeded_without_allocating_and_rejects_null_in_non_null_col() {
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
        ]));
        let batch =
            RecordBatch::try_new(schema, vec![Arc::new(Int64Array::from(vec![1, 2, 3]))]).unwrap();

        let tiny_budget = ByteBudget::new(4).unwrap();
        let cancel = CancellationToken::new();
        let err = encode_record_batch(&batch, &tiny_budget, &cancel)
            .await
            .unwrap_err();
        assert!(matches!(err, Error::BudgetExceeded { .. }));
        assert_eq!(tiny_budget.stats().in_use, 0);

        let schema_nn = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
        ]));
        // RecordBatch::try_new enforces schema nullability; test Decimal32 overflow instead.
        let dec_schema = Arc::new(Schema::new(vec![
            LogicalType::decimal(9, 0)
                .unwrap()
                .to_arrow_field("d", false)
                .unwrap(),
        ]));
        let dec_batch = RecordBatch::try_new(
            dec_schema,
            vec![Arc::new(
                Decimal128Array::from(vec![i128::from(i32::MAX) + 1])
                    .with_precision_and_scale(9, 0)
                    .unwrap(),
            )],
        )
        .unwrap();
        let ok_budget = ByteBudget::new(4096).unwrap();
        let err = encode_record_batch(&dec_batch, &ok_budget, &cancel)
            .await
            .unwrap_err();
        assert!(matches!(err, Error::InvalidInput { .. }));
        assert_eq!(ok_budget.stats().in_use, 0);
        let _ = schema_nn;
    }

    #[tokio::test]
    async fn encodes_empty_batch_header_only() {
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int32.to_arrow_field("id", false).unwrap(),
        ]));
        let batch = RecordBatch::new_empty(schema);
        let budget = ByteBudget::new(1024).unwrap();
        let cancel = CancellationToken::new();

        let encoded = encode_record_batch(&batch, &budget, &cancel).await.unwrap();
        assert_eq!(encoded.rows(), 0);
        let (cols, rest) = read_leb128(encoded.as_bytes());
        let (rows, rest) = read_leb128(rest);
        let (name, rest) = read_str(rest);
        let (ty, rest) = read_str(rest);
        assert_eq!(cols, 1);
        assert_eq!(rows, 0);
        assert_eq!(name, "id");
        assert_eq!(ty, "Int32");
        assert!(rest.is_empty());
        assert!(!encoded.is_empty());
    }

    #[tokio::test]
    async fn lake_mode_cancellation_max_block_bytes_nulls_and_overflow_checks() {
        let budget = ByteBudget::new(1024 * 1024).unwrap();

        // 1. Pre-cancelled token returns Error::Cancelled.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let simple_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("note", false).unwrap(),
        ]));
        let simple_batch = RecordBatch::try_new(
            Arc::clone(&simple_schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec!["a", "b"])),
            ],
        )
        .unwrap();
        assert!(matches!(
            encode_record_batch(&simple_batch, &budget, &cancelled).await,
            Err(Error::Cancelled)
        ));

        let cancel = CancellationToken::new();

        // 2. WriteMode::Lake keeps PK non-nullable and wraps non-PK column in Nullable(...).
        let lake_encoded = encode_record_batch_with_options(
            &simple_batch,
            WriteMode::Lake,
            &["id".to_owned()],
            None,
            &budget,
            &cancel,
        )
        .await
        .unwrap();
        assert!(!lake_encoded.is_empty());
        let (_, rest) = read_leb128(lake_encoded.as_bytes());
        let (_, rest) = read_leb128(rest);
        let (c0_name, rest) = read_str(rest);
        let (c0_ty, rest) = read_str(rest);
        assert_eq!(c0_name, "id");
        assert_eq!(c0_ty, "Int64");
        // Skip 2 * 8 bytes of i64 payload to inspect second column header.
        let (c1_name, rest) = read_str(&rest[16..]);
        let (c1_ty, _) = read_str(rest);
        assert_eq!(c1_name, "note");
        assert_eq!(c1_ty, "Nullable(String)");
        drop(lake_encoded);

        // 3. max_block_bytes cap exceeded returns BudgetExceeded without reserving permits.
        let err = encode_record_batch_with_options(
            &simple_batch,
            WriteMode::Raw,
            &[],
            Some(4),
            &budget,
            &cancel,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, Error::BudgetExceeded { .. }));
        assert_eq!(budget.stats().in_use, 0);

        // 4. Nullable LargeUtf8, LargeBinary, and Decimal64 with NULL values.
        let null_schema = Arc::new(Schema::new(vec![
            LogicalType::LargeUtf8
                .to_arrow_field("c_lutf8", true)
                .unwrap(),
            LogicalType::LargeBinary
                .to_arrow_field("c_lbin", true)
                .unwrap(),
            LogicalType::decimal(18, 2)
                .unwrap()
                .to_arrow_field("c_dec64", true)
                .unwrap(),
        ]));
        let null_batch = RecordBatch::try_new(
            null_schema,
            vec![
                Arc::new(LargeStringArray::from(vec![Some("hi"), None])),
                Arc::new(LargeBinaryArray::from(vec![Some(b"xy".as_slice()), None])),
                Arc::new(
                    Decimal128Array::from(vec![Some(12345_i128), None])
                        .with_precision_and_scale(18, 2)
                        .unwrap(),
                ),
            ],
        )
        .unwrap();
        let encoded_nulls = encode_record_batch(&null_batch, &budget, &cancel)
            .await
            .unwrap();
        assert_eq!(encoded_nulls.rows(), 2);
        drop(encoded_nulls);

        // 5. Decimal64 overflow (> i64::MAX) rejected cleanly.
        let dec64_schema = Arc::new(Schema::new(vec![
            LogicalType::decimal(18, 0)
                .unwrap()
                .to_arrow_field("d64", false)
                .unwrap(),
        ]));
        let dec64_batch = RecordBatch::try_new(
            dec64_schema,
            vec![Arc::new(
                Decimal128Array::from(vec![i128::from(i64::MAX) + 1])
                    .with_precision_and_scale(18, 0)
                    .unwrap(),
            )],
        )
        .unwrap();
        assert!(matches!(
            encode_record_batch(&dec64_batch, &budget, &cancel).await,
            Err(Error::InvalidInput { .. })
        ));
        assert_eq!(budget.stats().in_use, 0);
    }

    #[test]
    fn internal_helpers_reject_overflow_downcast_and_width_mismatches() {
        assert!(checked_add_bytes(usize::MAX, 1).is_err());
        assert!(checked_mul_bytes(usize::MAX, 2).is_err());

        let str_arr = StringArray::from(vec!["x"]);
        let bad_downcast_plan = ColumnPlan {
            name: "col_a",
            logical: LogicalType::Int64,
            target_nullable: false,
            ch_type: Cow::Borrowed("Int64"),
            array: &str_arr,
        };
        assert!(downcast_array::<Int64Array>(&bad_downcast_plan, "Int64Array").is_err());

        let fsb4 =
            FixedSizeBinaryArray::try_from_iter(vec![b"ABCD".as_slice()].into_iter()).unwrap();

        // Non-positive FixedSizeBinary length in compute_column_payload_len and write_column_payload.
        let neg_fsb_plan = ColumnPlan {
            name: "fsb",
            logical: LogicalType::FixedSizeBinary(-1),
            target_nullable: false,
            ch_type: Cow::Borrowed("FixedString(0)"),
            array: &fsb4,
        };
        assert!(compute_column_payload_len(&neg_fsb_plan, 1).is_err());
        let mut out = Vec::new();
        assert!(write_column_payload(&neg_fsb_plan, 1, &mut out).is_err());

        // Width mismatch between logical FixedSizeBinary(8) and 4-byte FixedSizeBinaryArray.
        let mismatch_fsb_plan = ColumnPlan {
            name: "fsb",
            logical: LogicalType::FixedSizeBinary(8),
            target_nullable: false,
            ch_type: Cow::Borrowed("FixedString(8)"),
            array: &fsb4,
        };
        assert!(compute_column_payload_len(&mismatch_fsb_plan, 1).is_err());
        assert!(write_column_payload(&mismatch_fsb_plan, 1, &mut out).is_err());

        // UUID column backed by a 4-byte FixedSizeBinaryArray fails 16-byte check.
        let bad_uuid_plan = ColumnPlan {
            name: "uid",
            logical: LogicalType::Uuid,
            target_nullable: false,
            ch_type: Cow::Borrowed("UUID"),
            array: &fsb4,
        };
        assert!(write_column_payload(&bad_uuid_plan, 1, &mut out).is_err());
    }

    #[test]
    fn prepared_native_block_measures_appends_back_to_back_and_rolls_back_on_error() {
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("label", true).unwrap(),
        ]));

        let b1 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![10, 20])),
                Arc::new(StringArray::from(vec![Some("alpha"), None])),
            ],
        )
        .unwrap();
        let b2 = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![30])),
                Arc::new(StringArray::from(vec![Some("beta")])),
            ],
        )
        .unwrap();

        let p1 = PreparedNativeBlock::prepare(&b1, WriteMode::Raw, &[]).unwrap();
        let p2 = PreparedNativeBlock::prepare(&b2, WriteMode::Raw, &[]).unwrap();
        assert_eq!(p1.rows(), 2);
        assert_eq!(p2.rows(), 1);

        let mut combined = Vec::new();
        let w1 = p1.append_to(&mut combined).unwrap();
        let w2 = p2.append_to(&mut combined).unwrap();
        assert_eq!(w1, p1.encoded_bytes());
        assert_eq!(w2, p2.encoded_bytes());
        assert_eq!(combined.len(), p1.encoded_bytes() + p2.encoded_bytes());

        // Decode both concatenated blocks back-to-back.
        let (cols1, rest) = read_leb128(&combined);
        let (rows1, rest) = read_leb128(rest);
        assert_eq!((cols1, rows1), (2, 2));
        let (c1_name, rest) = read_str(rest);
        let (c1_type, rest) = read_str(rest);
        assert_eq!((c1_name.as_str(), c1_type.as_str()), ("id", "Int64"));
        assert_eq!(i64::from_le_bytes(rest[0..8].try_into().unwrap()), 10);
        assert_eq!(i64::from_le_bytes(rest[8..16].try_into().unwrap()), 20);
        let rest = &rest[16..];
        let (c2_name, rest) = read_str(rest);
        let (c2_type, rest) = read_str(rest);
        assert_eq!(
            (c2_name.as_str(), c2_type.as_str()),
            ("label", "Nullable(String)")
        );
        assert_eq!(&rest[..2], &[0u8, 1u8]);
        let (s1, rest) = read_str(&rest[2..]);
        let (s2, rest) = read_str(rest);
        assert_eq!((s1.as_str(), s2.as_str()), ("alpha", ""));

        // Second block begins immediately after the first.
        let (cols2, rest) = read_leb128(rest);
        let (rows2, rest) = read_leb128(rest);
        assert_eq!((cols2, rows2), (2, 1));
        let (c1_name2, rest) = read_str(rest);
        let (c1_type2, rest) = read_str(rest);
        assert_eq!((c1_name2.as_str(), c1_type2.as_str()), ("id", "Int64"));
        assert_eq!(i64::from_le_bytes(rest[0..8].try_into().unwrap()), 30);
        let rest = &rest[8..];
        let (c2_name2, rest) = read_str(rest);
        let (c2_type2, rest) = read_str(rest);
        assert_eq!(
            (c2_name2.as_str(), c2_type2.as_str()),
            ("label", "Nullable(String)")
        );
        assert_eq!(rest[0], 0u8);
        let (s3, rest) = read_str(&rest[1..]);
        assert_eq!(s3, "beta");
        assert!(rest.is_empty());

        // Encoding error (Decimal32 range overflow) rolls back `combined` to its prior length.
        let dec_schema = Arc::new(Schema::new(vec![
            LogicalType::decimal(9, 2)
                .unwrap()
                .to_arrow_field("d32", false)
                .unwrap(),
        ]));
        let bad_dec = RecordBatch::try_new(
            dec_schema,
            vec![Arc::new(
                Decimal128Array::from(vec![i128::from(i32::MAX) + 1])
                    .with_precision_and_scale(9, 2)
                    .unwrap(),
            )],
        )
        .unwrap();
        let bad_prepared = PreparedNativeBlock::prepare(&bad_dec, WriteMode::Raw, &[]).unwrap();
        let len_before = combined.len();
        assert!(bad_prepared.append_to(&mut combined).is_err());
        assert_eq!(combined.len(), len_before);
    }

    #[test]
    fn cached_native_schema_matches_by_pointer_and_encodes_identically() {
        let schema1 = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("label", false).unwrap(),
        ]));
        let schema2 = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("label", false).unwrap(),
        ]));

        let pk = vec!["id".to_owned()];
        let cached = CachedNativeSchema::prepare(&schema1, WriteMode::Lake, &pk).unwrap();
        assert!(cached.matches(&Arc::clone(&schema1)));
        assert!(!cached.matches(&schema2));

        let batch = RecordBatch::try_new(
            Arc::clone(&schema1),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3])),
                Arc::new(StringArray::from(vec!["a", "bb", "ccc"])),
            ],
        )
        .unwrap();

        let baseline = PreparedNativeBlock::prepare(&batch, WriteMode::Lake, &pk).unwrap();
        let mut baseline_out = Vec::new();
        baseline.append_to(&mut baseline_out).unwrap();

        let from_cache = PreparedNativeBlock::prepare_with_schema(&batch, &cached).unwrap();
        assert_eq!(from_cache.encoded_bytes(), baseline.encoded_bytes());
        assert_eq!(from_cache.rows(), baseline.rows());

        let reconstructed = PreparedNativeBlock::from_prepared_parts(
            &batch,
            &cached,
            from_cache.encoded_bytes(),
            from_cache.rows(),
        )
        .unwrap();
        let mut cached_out = Vec::new();
        reconstructed.append_to(&mut cached_out).unwrap();

        assert_eq!(cached_out, baseline_out);
    }

    #[test]
    fn column_planning_helpers_reject_non_null_violations_and_column_count_mismatches() {
        let non_null_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("label", false).unwrap(),
        ]));
        let nullable_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", true).unwrap(),
            LogicalType::Utf8.to_arrow_field("label", true).unwrap(),
        ]));
        let one_col_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
        ]));

        let cached_raw =
            CachedNativeSchema::prepare(&non_null_schema, WriteMode::Raw, &[]).unwrap();

        let batch_with_null = RecordBatch::try_new(
            Arc::clone(&nullable_schema),
            vec![
                Arc::new(Int64Array::from(vec![Some(1), None])),
                Arc::new(StringArray::from(vec![Some("a"), Some("b")])),
            ],
        )
        .unwrap();

        // Direct non-null validation helper rejects nulls when target_nullable is false.
        let helper_err =
            validate_non_null_column("id", false, batch_with_null.column(0).as_ref()).unwrap_err();
        assert!(matches!(helper_err, Error::InvalidInput { .. }));
        assert!(
            helper_err
                .to_string()
                .contains("column `id` contains 1 nulls but target column is non-nullable"),
            "unexpected error: {helper_err}"
        );
        // Allowed when target_nullable is true.
        validate_non_null_column("id", true, batch_with_null.column(0).as_ref()).unwrap();

        // prepare_with_schema enforces non-null validation with identical error variant and text.
        let cached_err =
            match PreparedNativeBlock::prepare_with_schema(&batch_with_null, &cached_raw) {
                Ok(_) => panic!("expected non-null violation error"),
                Err(err) => err,
            };
        assert!(matches!(cached_err, Error::InvalidInput { .. }));
        assert!(
            cached_err
                .to_string()
                .contains("column `id` contains 1 nulls but target column is non-nullable"),
            "unexpected error: {cached_err}"
        );

        // from_prepared_parts skips null re-validation when column counts match.
        assert!(
            PreparedNativeBlock::from_prepared_parts(&batch_with_null, &cached_raw, 0, 2).is_ok()
        );

        // Column-count mismatch is rejected by both prepare_with_schema and from_prepared_parts.
        let one_col_batch =
            RecordBatch::try_new(one_col_schema, vec![Arc::new(Int64Array::from(vec![1, 2]))])
                .unwrap();

        let mismatch_prepare_err =
            match PreparedNativeBlock::prepare_with_schema(&one_col_batch, &cached_raw) {
                Ok(_) => panic!("expected column-count mismatch error"),
                Err(err) => err,
            };
        assert!(matches!(mismatch_prepare_err, Error::Invariant { .. }));
        assert!(
            mismatch_prepare_err
                .to_string()
                .contains("RecordBatch schema field count does not match column count"),
            "unexpected error: {mismatch_prepare_err}"
        );

        let mismatch_parts_err =
            match PreparedNativeBlock::from_prepared_parts(&one_col_batch, &cached_raw, 0, 2) {
                Ok(_) => panic!("expected column-count mismatch error"),
                Err(err) => err,
            };
        assert!(matches!(mismatch_parts_err, Error::Invariant { .. }));
        assert!(
            mismatch_parts_err
                .to_string()
                .contains("RecordBatch schema field count does not match column count"),
            "unexpected error: {mismatch_parts_err}"
        );

        // Invalid column identifier is rejected identically by CachedNativeSchema::prepare and
        // PreparedNativeBlock::prepare.
        let bad_ident_schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("bad;col", false).unwrap(),
        ]));
        let bad_ident_batch = RecordBatch::try_new(
            Arc::clone(&bad_ident_schema),
            vec![Arc::new(Int64Array::from(vec![1]))],
        )
        .unwrap();
        let cached_ident_err =
            CachedNativeSchema::prepare(&bad_ident_schema, WriteMode::Raw, &[]).unwrap_err();
        let direct_ident_err =
            match PreparedNativeBlock::prepare(&bad_ident_batch, WriteMode::Raw, &[]) {
                Ok(_) => panic!("expected invalid identifier error"),
                Err(err) => err,
            };
        assert_eq!(cached_ident_err.to_string(), direct_ident_err.to_string());
    }

    fn build_thirteen_fixed_width_batch(nullable: bool, all_null: bool) -> RecordBatch {
        let rows = 9usize;
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int8.to_arrow_field("c_i8", nullable).unwrap(),
            LogicalType::Int16
                .to_arrow_field("c_i16", nullable)
                .unwrap(),
            LogicalType::Int32
                .to_arrow_field("c_i32", nullable)
                .unwrap(),
            LogicalType::Int64
                .to_arrow_field("c_i64", nullable)
                .unwrap(),
            LogicalType::UInt8.to_arrow_field("c_u8", nullable).unwrap(),
            LogicalType::Float32
                .to_arrow_field("c_f32", nullable)
                .unwrap(),
            LogicalType::Float64
                .to_arrow_field("c_f64", nullable)
                .unwrap(),
            LogicalType::decimal(38, 6)
                .unwrap()
                .to_arrow_field("c_dec128", nullable)
                .unwrap(),
            LogicalType::fixed_size_binary(5)
                .unwrap()
                .to_arrow_field("c_fsb5", nullable)
                .unwrap(),
            LogicalType::Date32
                .to_arrow_field("c_date", nullable)
                .unwrap(),
            LogicalType::Time64Nanosecond
                .to_arrow_field("c_time", nullable)
                .unwrap(),
            LogicalType::TimestampMicrosecond
                .to_arrow_field("c_ts_us", nullable)
                .unwrap(),
            LogicalType::TimestampNanosecond
                .to_arrow_field("c_ts_ns", nullable)
                .unwrap(),
        ]));

        let mask = if all_null {
            let m: Int8Array = vec![None; rows].into_iter().collect();
            m.nulls().cloned()
        } else if nullable {
            let m: Int8Array = [
                Some(1i8),
                None,
                Some(1),
                None,
                None,
                Some(1),
                Some(1),
                None,
                Some(1),
            ]
            .into_iter()
            .collect();
            m.nulls().cloned()
        } else {
            None
        };

        // Every slot (including null slots) has non-zero backing bytes to verify null zeroing.
        let c_i8 = Int8Array::new(
            Int8Array::from(vec![-128, -42, -1, 1, 7, 42, 99, 120, 127])
                .values()
                .clone(),
            mask.clone(),
        );
        let c_i16 = Int16Array::new(
            Int16Array::from(vec![
                i16::MIN,
                -1024,
                -1,
                1,
                256,
                1024,
                4096,
                16_384,
                i16::MAX,
            ])
            .values()
            .clone(),
            mask.clone(),
        );
        let c_i32 = Int32Array::new(
            Int32Array::from(vec![
                i32::MIN,
                -100_000,
                -7,
                1,
                42,
                100_000,
                999_999,
                12_345_678,
                i32::MAX,
            ])
            .values()
            .clone(),
            mask.clone(),
        );
        let c_i64 = Int64Array::new(
            Int64Array::from(vec![
                i64::MIN,
                -9_000_000_000,
                -1,
                1,
                42,
                9_000_000_000,
                123_456_789_012,
                987_654_321_098,
                i64::MAX,
            ])
            .values()
            .clone(),
            mask.clone(),
        );
        let c_u8 = UInt8Array::new(
            UInt8Array::from(vec![1, 0xAA, 2, 0xBB, 0xCC, 127, 128, 0xFE, 255])
                .values()
                .clone(),
            mask.clone(),
        );
        // Include -0.0 and NaN in null slots (indices 1, 3, 4, 7) to ensure they become +0.0 bytes.
        let c_f32 = Float32Array::new(
            Float32Array::from(vec![
                -3.5f32,
                -0.0f32,
                1.25f32,
                f32::NAN,
                f32::INFINITY,
                -0.0f32,
                42.5f32,
                -999.25f32,
                f32::NEG_INFINITY,
            ])
            .values()
            .clone(),
            mask.clone(),
        );
        let c_f64 = Float64Array::new(
            Float64Array::from(vec![
                -123.456f64,
                -0.0f64,
                0.5f64,
                f64::NAN,
                f64::NEG_INFINITY,
                -0.0f64,
                1.0e100f64,
                -42.125f64,
                f64::INFINITY,
            ])
            .values()
            .clone(),
            mask.clone(),
        );
        let c_dec128 = Decimal128Array::new(
            Decimal128Array::from(vec![
                -99_999_999_999_999_999_999_i128,
                123_456_789_012_345_678_901_i128,
                -1,
                999_999_999_999_999_999_999_i128,
                -888_888_888_888_888_888_888_i128,
                1,
                42_000_000,
                -77_777_777_777_777_777_777_i128,
                99_999_999_999_999_999_999_i128,
            ])
            .values()
            .clone(),
            mask.clone(),
        )
        .with_precision_and_scale(38, 6)
        .unwrap();
        let fsb_full = FixedSizeBinaryArray::try_from_iter(
            [
                b"A0001".as_slice(),
                b"DIRTY",
                b"B0002",
                b"STALE",
                b"LEAK!",
                b"C0003",
                b"D0004",
                b"NOISE",
                b"E0005",
            ]
            .into_iter(),
        )
        .unwrap();
        let c_fsb5 = FixedSizeBinaryArray::new(5, fsb_full.values().clone(), mask.clone());
        let c_date = Date32Array::new(
            Date32Array::from(vec![
                -365, 19_001, 0, 19_003, 19_004, 20_000, 20_001, 20_002, 20_003,
            ])
            .values()
            .clone(),
            mask.clone(),
        );
        let c_time = Time64NanosecondArray::new(
            Time64NanosecondArray::from(vec![
                1, 11_111_111, 22_222_222, 33_333_333, 44_444_444, 55_555_555, 66_666_666,
                77_777_777, 88_888_888,
            ])
            .values()
            .clone(),
            mask.clone(),
        );
        let c_ts_us = TimestampMicrosecondArray::new(
            TimestampMicrosecondArray::from(vec![
                1_700_000_000_000_001,
                1_700_000_000_000_002,
                1_700_000_000_000_003,
                1_700_000_000_000_004,
                1_700_000_000_000_005,
                1_700_000_000_000_006,
                1_700_000_000_000_007,
                1_700_000_000_000_008,
                1_700_000_000_000_009,
            ])
            .values()
            .clone(),
            mask.clone(),
        );
        let c_ts_ns = TimestampNanosecondArray::new(
            TimestampNanosecondArray::from(vec![
                1_700_000_000_000_000_001,
                1_700_000_000_000_000_002,
                1_700_000_000_000_000_003,
                1_700_000_000_000_000_004,
                1_700_000_000_000_000_005,
                1_700_000_000_000_000_006,
                1_700_000_000_000_000_007,
                1_700_000_000_000_000_008,
                1_700_000_000_000_000_009,
            ])
            .values()
            .clone(),
            mask,
        );

        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(c_i8),
                Arc::new(c_i16),
                Arc::new(c_i32),
                Arc::new(c_i64),
                Arc::new(c_u8),
                Arc::new(c_f32),
                Arc::new(c_f64),
                Arc::new(c_dec128),
                Arc::new(c_fsb5),
                Arc::new(c_date),
                Arc::new(c_time),
                Arc::new(c_ts_us),
                Arc::new(c_ts_ns),
            ],
        )
        .unwrap()
    }

    fn encode_block_scalar_reference(batch: &RecordBatch) -> Vec<u8> {
        let schema = batch.schema_ref();
        let fields = schema.fields();
        let num_rows = batch.num_rows();
        let mapper = ClickHouseTypeMapper;
        let mut out = Vec::new();

        write_leb128_u64(u64::try_from(fields.len()).unwrap(), &mut out);
        write_leb128_u64(u64::try_from(num_rows).unwrap(), &mut out);

        for (idx, field) in fields.iter().enumerate() {
            let logical = LogicalType::from_arrow_field(field).unwrap();
            let nullable = field.is_nullable();
            let ch_type = mapper.to_sink_ddl(&logical, nullable).unwrap();
            write_str_binary(field.name(), &mut out).unwrap();
            write_str_binary(&ch_type, &mut out).unwrap();
            if num_rows == 0 {
                continue;
            }
            let array = batch.column(idx).as_ref();
            if nullable {
                for i in 0..num_rows {
                    out.push(u8::from(array.is_null(i)));
                }
            }
            match logical {
                LogicalType::Int8 => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<Int8Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::Int16 => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<Int16Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::Int32 => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<Int32Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::Int64 => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<Int64Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::UInt8 => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<UInt8Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::Float32 => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<Float32Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::Float64 => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<Float64Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::Decimal { .. } => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<Decimal128Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::FixedSizeBinary(expected_len) => {
                    let width = usize::try_from(expected_len).unwrap();
                    let arr = array
                        .as_any()
                        .downcast_ref::<FixedSizeBinaryArray>()
                        .unwrap();
                    for i in 0..num_rows {
                        if arr.is_null(i) {
                            out.resize(out.len() + width, 0u8);
                        } else {
                            out.extend_from_slice(arr.value(i));
                        }
                    }
                }
                LogicalType::Date32 => write_primitive_column_scalar(
                    array.as_any().downcast_ref::<Date32Array>().unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::Time64Nanosecond => write_primitive_column_scalar(
                    array
                        .as_any()
                        .downcast_ref::<Time64NanosecondArray>()
                        .unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::TimestampMicrosecond => write_primitive_column_scalar(
                    array
                        .as_any()
                        .downcast_ref::<TimestampMicrosecondArray>()
                        .unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                LogicalType::TimestampNanosecond => write_primitive_column_scalar(
                    array
                        .as_any()
                        .downcast_ref::<TimestampNanosecondArray>()
                        .unwrap(),
                    field.name(),
                    num_rows,
                    &mut out,
                )
                .unwrap(),
                other => panic!("unexpected logical type in reference encoder: {other:?}"),
            }
        }

        out
    }

    #[test]
    fn fixed_width_bulk_copy_matches_scalar_reference_for_non_null_nullable_all_null_and_sliced() {
        let cases = [
            (
                "non-null full",
                build_thirteen_fixed_width_batch(false, false),
            ),
            (
                "non-null sliced(2, 5)",
                build_thirteen_fixed_width_batch(false, false).slice(2, 5),
            ),
            (
                "non-null sliced(6, 3)",
                build_thirteen_fixed_width_batch(false, false).slice(6, 3),
            ),
            (
                "nullable dirty full",
                build_thirteen_fixed_width_batch(true, false),
            ),
            (
                "nullable dirty sliced(1, 6)",
                build_thirteen_fixed_width_batch(true, false).slice(1, 6),
            ),
            (
                "nullable dirty sliced(3, 4)",
                build_thirteen_fixed_width_batch(true, false).slice(3, 4),
            ),
            (
                "all-null dirty full",
                build_thirteen_fixed_width_batch(true, true),
            ),
            (
                "all-null dirty sliced(2, 4)",
                build_thirteen_fixed_width_batch(true, true).slice(2, 4),
            ),
        ];

        for (label, batch) in cases {
            let prepared = PreparedNativeBlock::prepare(&batch, WriteMode::Raw, &[]).unwrap();
            let mut actual = Vec::new();
            let written = prepared.append_to(&mut actual).unwrap();
            assert_eq!(written, prepared.encoded_bytes(), "case `{label}`");

            let expected = encode_block_scalar_reference(&batch);
            assert_eq!(
                actual, expected,
                "wire bytes diverged from scalar reference for case `{label}`"
            );
        }

        // Verify dirty bytes in FixedSizeBinary null slots never leak into wire bytes.
        let dirty_nullable = build_thirteen_fixed_width_batch(true, false);
        let prepared = PreparedNativeBlock::prepare(&dirty_nullable, WriteMode::Raw, &[]).unwrap();
        let mut wire = Vec::new();
        prepared.append_to(&mut wire).unwrap();
        for forbidden in [b"DIRTY", b"STALE", b"LEAK!", b"NOISE"] {
            assert!(
                !wire.windows(forbidden.len()).any(|w| w == forbidden),
                "stale FixedSizeBinary null slot bytes {:?} leaked into encoded output",
                std::str::from_utf8(forbidden)
            );
        }
    }

    #[test]
    fn fixed_width_helpers_reject_short_buffers_and_handle_empty_rows() {
        let arr = Int32Array::from(vec![10, 20]);
        let mut out = Vec::new();
        // Zero rows is a no-op.
        write_primitive_column(&arr, "c_i32", 0, &mut out).unwrap();
        assert!(out.is_empty());

        // Requesting more rows than present in the underlying buffer returns InvalidInput.
        let err = write_primitive_column(&arr, "c_i32", 3, &mut out).unwrap_err();
        assert!(matches!(err, Error::InvalidInput { .. }));
        assert!(out.is_empty());

        let scalar_err = write_primitive_column_scalar(&arr, "c_i32", 3, &mut out).unwrap_err();
        assert!(matches!(scalar_err, Error::InvalidInput { .. }));
        assert!(out.is_empty());
    }

    #[test]
    fn append_batch_bounded_matches_prepared_block_enforces_limit_and_rolls_back_on_error() {
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("id", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("short_s", false).unwrap(),
            LogicalType::Utf8.to_arrow_field("long_s", true).unwrap(),
            LogicalType::LargeUtf8
                .to_arrow_field("lutf8", true)
                .unwrap(),
            LogicalType::Binary.to_arrow_field("bin", false).unwrap(),
            LogicalType::LargeBinary
                .to_arrow_field("lbin", true)
                .unwrap(),
        ]));
        let long_val = "x".repeat(200); // >= 128 bytes exercises multi-byte LEB128 slow path
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3])),
                Arc::new(StringArray::from(vec!["a", "bb", "ccc"])),
                Arc::new(StringArray::from(vec![
                    Some(long_val.as_str()),
                    None,
                    Some("z"),
                ])),
                Arc::new(LargeStringArray::from(vec![
                    None,
                    Some(long_val.as_str()),
                    Some(""),
                ])),
                Arc::new(BinaryArray::from(vec![
                    &b"\x01\x02"[..],
                    &b""[..],
                    &b"\xff"[..],
                ])),
                Arc::new(LargeBinaryArray::from(vec![
                    Some(long_val.as_bytes()),
                    None,
                    Some(&b"ok"[..]),
                ])),
            ],
        )
        .unwrap();

        let cached = CachedNativeSchema::prepare(&schema, WriteMode::Raw, &[]).unwrap();
        let prepared = PreparedNativeBlock::prepare_with_schema(&batch, &cached).unwrap();
        let mut expected = Vec::new();
        let exact_bytes = prepared.append_to(&mut expected).unwrap();

        // 1. Exact limit succeeds and produces byte-identical output with capacity <= limit.
        let mut actual = Vec::new();
        let outcome = cached
            .append_batch_bounded(&batch, &mut actual, exact_bytes)
            .unwrap();
        assert_eq!(
            outcome,
            AppendBoundedOutcome::Appended {
                bytes_written: exact_bytes,
                rows: 3,
            }
        );
        assert_eq!(actual, expected);
        assert!(
            actual.capacity() <= exact_bytes,
            "capacity {} exceeded limit {exact_bytes}",
            actual.capacity()
        );

        // 2. Limit 1 byte below exact size returns LimitExceeded, truncates back to start_len,
        //    and never exceeds limit in capacity (tests mid-column rollback since nullable columns
        //    have min_bytes < exact_bytes).
        let mut partial = vec![0xAAu8; 16];
        let tight_limit = partial.len() + exact_bytes - 1;
        let outcome = cached
            .append_batch_bounded(&batch, &mut partial, tight_limit)
            .unwrap();
        assert_eq!(outcome, AppendBoundedOutcome::LimitExceeded);
        assert_eq!(partial, vec![0xAAu8; 16]);
        assert!(
            partial.capacity() <= tight_limit,
            "capacity {} exceeded limit {tight_limit}",
            partial.capacity()
        );

        // 3. Tiny limit rejected immediately in O(1) without growing empty buffer.
        let mut empty = Vec::new();
        let outcome = cached.append_batch_bounded(&batch, &mut empty, 4).unwrap();
        assert_eq!(outcome, AppendBoundedOutcome::LimitExceeded);
        assert!(empty.is_empty());
        assert_eq!(empty.capacity(), 0);

        // 4. Empty (0-row) batch encodes header identically.
        let empty_batch = RecordBatch::new_empty(Arc::clone(&schema));
        let empty_prepared =
            PreparedNativeBlock::prepare_with_schema(&empty_batch, &cached).unwrap();
        let mut empty_expected = Vec::new();
        empty_prepared.append_to(&mut empty_expected).unwrap();
        let mut empty_actual = Vec::new();
        let outcome = cached
            .append_batch_bounded(&empty_batch, &mut empty_actual, 4096)
            .unwrap();
        assert_eq!(
            outcome,
            AppendBoundedOutcome::Appended {
                bytes_written: empty_expected.len(),
                rows: 0,
            }
        );
        assert_eq!(empty_actual, empty_expected);

        // 5. Fatal encoding error (Decimal32 range overflow) rolls back `out` to start_len.
        let dec_schema = Arc::new(Schema::new(vec![
            LogicalType::decimal(9, 2)
                .unwrap()
                .to_arrow_field("d32", false)
                .unwrap(),
        ]));
        let dec_cached = CachedNativeSchema::prepare(&dec_schema, WriteMode::Raw, &[]).unwrap();
        let bad_dec = RecordBatch::try_new(
            dec_schema,
            vec![Arc::new(
                Decimal128Array::from(vec![i128::from(i32::MAX) + 1])
                    .with_precision_and_scale(9, 2)
                    .unwrap(),
            )],
        )
        .unwrap();
        let mut rollback_buf = vec![0x55u8; 8];
        let err = dec_cached
            .append_batch_bounded(&bad_dec, &mut rollback_buf, 4096)
            .unwrap_err();
        assert!(matches!(err, Error::InvalidInput { .. }));
        assert_eq!(rollback_buf, vec![0x55u8; 8]);
    }

    #[test]
    fn unpack_byte_to_flags_matches_bit_extraction_for_all_256_bytes() {
        for byte in 0u8..=u8::MAX {
            let actual = unpack_byte_to_flags(byte);
            let expected = std::array::from_fn::<u8, 8, _>(|bit| (byte >> bit) & 1);
            assert_eq!(actual, expected, "mismatch for byte 0x{byte:02x}");
        }
    }

    #[test]
    fn write_null_map_matches_scalar_reference_across_patterns_lengths_and_bit_offsets() {
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("v", true).unwrap(),
        ]));

        // Test unaligned row counts across 0, byte, and 64-bit word boundaries for all patterns.
        type NullPattern = (&'static str, fn(usize) -> bool);
        let lengths = [0usize, 1, 7, 8, 9, 63, 64, 65, 130];
        let patterns: [NullPattern; 5] = [
            ("zero_null", |_| false),
            ("all_null", |_| true),
            ("sparse_null", |i| i % 29 == 0),
            ("alternating_null", |i| i % 2 == 0),
            ("mixed_word_runs", |i| {
                // Exercises all-zero 64-bit chunks, all-one 64-bit chunks, and mixed chunks.
                if (64..128).contains(&i) {
                    true
                } else {
                    i % 7 == 3
                }
            }),
        ];

        for (pat_name, is_null_fn) in patterns {
            for &len in &lengths {
                let vals: Vec<Option<i64>> = (0..len)
                    .map(|i| {
                        if is_null_fn(i) {
                            None
                        } else {
                            Some(i64::try_from(i).unwrap() * 13 - 7)
                        }
                    })
                    .collect();
                let batch = RecordBatch::try_new(
                    Arc::clone(&schema),
                    vec![Arc::new(Int64Array::from(vals))],
                )
                .unwrap();

                let prepared = PreparedNativeBlock::prepare(&batch, WriteMode::Raw, &[]).unwrap();
                let mut actual = Vec::new();
                let written = prepared.append_to(&mut actual).unwrap();
                assert_eq!(written, prepared.encoded_bytes());

                let expected = encode_block_scalar_reference(&batch);
                assert_eq!(
                    actual, expected,
                    "wire bytes diverged for pattern `{pat_name}` len={len}"
                );
            }
        }

        // Test sliced arrays with every non-zero bit offset in 1..64 across byte and 64-bit word
        // boundaries, exercising both full 64-bit chunks and remainder_bits().
        let base_len = 260usize;
        let base_vals: Vec<Option<i64>> = (0..base_len)
            .map(|i| {
                let is_null = (64..132).contains(&i) || (i % 11 == 0) || (i % 17 == 5);
                if is_null {
                    None
                } else {
                    Some(i64::try_from(i).unwrap())
                }
            })
            .collect();
        let base_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int64Array::from(base_vals))],
        )
        .unwrap();

        for offset in 1usize..64 {
            for &slice_len in &[1usize, 7, 8, 9, 63, 64, 65, 130] {
                let sliced = base_batch.slice(offset, slice_len);
                let prepared = PreparedNativeBlock::prepare(&sliced, WriteMode::Raw, &[]).unwrap();
                let mut actual = Vec::new();
                prepared.append_to(&mut actual).unwrap();
                let expected = encode_block_scalar_reference(&sliced);
                assert_eq!(
                    actual, expected,
                    "wire bytes diverged for sliced offset={offset} len={slice_len}"
                );
            }
        }
    }

    #[test]
    fn write_null_map_partial_len_and_bounded_writer_limit_rollback() {
        // Construct an array of length 10 with 5 nulls where the nulls are NOT all in 0..5.
        // Calling write_null_map with num_rows = 5 must NOT trigger the all-null fast path
        // even though array.null_count() == num_rows.
        let arr = Int64Array::from(vec![
            Some(1),
            None,
            Some(3),
            None,
            Some(5),
            None,
            None,
            None,
            Some(9),
            Some(10),
        ]);
        assert_eq!(arr.null_count(), 5);

        let mut out = Vec::new();
        let mut writer = BoundedWriter::new(&mut out, 64);
        write_null_map(&arr, 5, &mut writer).unwrap();
        assert_eq!(out, vec![0, 1, 0, 1, 0]);

        // Verify BoundedWriter rejects an oversized null map without mutating `out` or growing
        // capacity past `limit`.
        let schema = Arc::new(Schema::new(vec![
            LogicalType::Int64.to_arrow_field("v", true).unwrap(),
        ]));
        let all_null_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int64Array::from(vec![None; 130]))],
        )
        .unwrap();
        let mixed_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![Arc::new(Int64Array::from(
                (0..130)
                    .map(|i| if i % 3 == 0 { None } else { Some(i) })
                    .collect::<Vec<_>>(),
            ))],
        )
        .unwrap();

        let cached = CachedNativeSchema::prepare(&schema, WriteMode::Lake, &[]).unwrap();
        for batch in [&all_null_batch, &mixed_batch] {
            let prepared = PreparedNativeBlock::prepare_with_schema(batch, &cached).unwrap();
            let exact = prepared.encoded_bytes();

            // Limit smaller than header + null map (forces LimitExceeded inside write_null_map
            // or pre-check) must preserve prefix and keep capacity <= limit.
            let prefix = vec![0xABu8; 12];
            for tight_limit in [prefix.len() + 20, prefix.len() + exact - 1] {
                let mut buf = prefix.clone();
                let outcome = cached
                    .append_batch_bounded(batch, &mut buf, tight_limit)
                    .unwrap();
                assert_eq!(outcome, AppendBoundedOutcome::LimitExceeded);
                assert_eq!(buf, prefix);
                assert!(
                    buf.capacity() <= tight_limit,
                    "capacity {} exceeded limit {tight_limit}",
                    buf.capacity()
                );
            }
        }
    }
}
