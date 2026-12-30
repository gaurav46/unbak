//! Clean-room PostgreSQL `COPY ... FORMAT binary` (`PGCOPY\n\xff\r\n\0`) wire parser and encoder.
//!
//! Implements PostgreSQL's documented binary `COPY` wire format:
//! - 19-byte header: 11-byte signature (`PGCOPY\n\xff\r\n\0`), 4-byte big-endian flags (critical
//!   bits `16..=31` must be zero), 4-byte big-endian header extension length followed by extension
//!   bytes.
//! - Row tuples: 2-byte big-endian signed field count (`i16`), followed by `nfields` fields each
//!   prefixed by a 4-byte big-endian signed byte length (`i32`, `-1` denotes SQL `NULL`) and
//!   big-endian wire payload.
//! - File trailer: 2-byte big-endian `-1_i16` (`0xFF, 0xFF`).
//!
//! # Security & Memory Safety
//!
//! - Every offset, length, and digit count is checked via `checked_add`, `checked_mul`,
//!   `usize::try_from`, and `.get(a..b)`.
//! - Strict bomb-protection caps govern header extensions, field payloads, `numeric` digit counts,
//!   and row counts.
//! - All data-scaled allocations reserve permits from [`unbak_core::ByteBudget`] and cooperate
//!   with [`tokio_util::sync::CancellationToken`].
//! - Raw cell bytes and values are never formatted into errors or logs (ADR 0009).

use std::sync::Arc;

use arrow_array::builder::{
    BinaryBuilder, BooleanBuilder, Date32Builder, Decimal128Builder, FixedSizeBinaryBuilder,
    Float32Builder, Float64Builder, Int8Builder, Int16Builder, Int32Builder, Int64Builder,
    LargeBinaryBuilder, LargeStringBuilder, StringBuilder, Time64NanosecondBuilder,
    TimestampMicrosecondBuilder, TimestampNanosecondBuilder, UInt8Builder,
};
#[cfg(any(test, feature = "test-support"))]
use arrow_array::{
    Array, BinaryArray, BooleanArray, Date32Array, Decimal128Array, FixedSizeBinaryArray,
    Float32Array, Float64Array, Int8Array, Int16Array, Int32Array, Int64Array, LargeBinaryArray,
    LargeStringArray, StringArray, Time64NanosecondArray, TimestampMicrosecondArray,
    TimestampNanosecondArray, UInt8Array,
};
use arrow_array::{ArrayRef, ListArray, RecordBatch};
use arrow_buffer::{NullBufferBuilder, OffsetBuffer, ScalarBuffer};
use arrow_schema::{FieldRef, SchemaRef};
use tokio_util::sync::CancellationToken;
#[cfg(test)]
use unbak_core::INITIAL_VARLEN_BYTES_PER_ROW;
use unbak_core::{
    Error as CoreError, compute_initial_capacities, fixed_row_bytes, is_varlen_logical, scale_bytes,
};
use unbak_types::LogicalType;

use crate::error::{PgResult, PgSourceError};

/// Official 11-byte PostgreSQL `COPY` binary signature (`PGCOPY\n\xff\r\n\0`).
pub const PGCOPY_SIGNATURE: &[u8; 11] = b"PGCOPY\n\xff\r\n\0";

/// Fixed minimum length of a PostgreSQL `COPY` binary header (11 signature + 4 flags + 4 ext len).
pub const PGCOPY_HEADER_LEN: usize = 19;

/// Bitmask for critical flags in the `PGCOPY` flags word (bits 16..=31).
///
/// Per PostgreSQL specification, readers must reject any stream setting unrecognized critical bits.
const PGCOPY_CRITICAL_FLAGS_MASK: u32 = 0xFFFF_0000;

/// Days between Unix epoch (`1970-01-01`) and PostgreSQL epoch (`2000-01-01`).
pub const PG_EPOCH_UNIX_DAYS: i32 = 10_957;

/// Microseconds between Unix epoch (`1970-01-01T00:00:00Z`) and PostgreSQL epoch
/// (`2000-01-01T00:00:00Z`).
pub const PG_EPOCH_UNIX_MICROS: i64 = 10_957_i64 * 86_400_i64 * 1_000_000_i64;

/// Maximum valid PostgreSQL `time` value in microseconds since midnight (`24:00:00`).
pub const MAX_PG_TIME_MICROS: i64 = 86_400_000_000;

/// Default maximum byte length of a single field payload (`64 MiB`).
pub const MAX_FIELD_BYTES: usize = 64 * 1024 * 1024;

/// Maximum permitted `PGCOPY` header extension length (`64 KiB`).
pub const MAX_HEADER_EXTENSION_BYTES: usize = 64 * 1024;

/// Maximum permitted base-10000 digit count in a single PostgreSQL `numeric` binary value.
pub const MAX_NUMERIC_DIGITS: u16 = 64;

/// Maximum rows decoded in a single `PGCOPY` stream without chunking (loop-bound cap).
pub const MAX_ROWS_PER_STREAM: usize = 10_000_000;

/// Default target Arrow `RecordBatch` payload size in bytes (`4 MiB`).
pub const DEFAULT_TARGET_BATCH_BYTES: usize = 4 * 1024 * 1024;

/// PostgreSQL `numeric` positive sign code (`NUMERIC_POS`).
const PG_NUMERIC_POS: u16 = 0x0000;
/// PostgreSQL `numeric` negative sign code (`NUMERIC_NEG`).
const PG_NUMERIC_NEG: u16 = 0x4000;
/// PostgreSQL `numeric` NaN sign code (`NUMERIC_NAN`).
const PG_NUMERIC_NAN: u16 = 0xC000;
/// PostgreSQL `numeric` +Infinity sign code (`NUMERIC_PINF`).
const PG_NUMERIC_PINF: u16 = 0xD000;
/// PostgreSQL `numeric` -Infinity sign code (`NUMERIC_NINF`).
const PG_NUMERIC_NINF: u16 = 0xF000;
/// Maximum valid display scale bitmask in PostgreSQL `numeric` (`NUMERIC_DSCALE_MASK`).
const PG_NUMERIC_DSCALE_MAX: u16 = 0x3FFF;

/// Compile-time powers of 10 from `10^0` through `10^38` for `Decimal128` scaling.
const POW10_U128: [u128; 39] = {
    let mut table = [1_u128; 39];
    let mut i = 1;
    while i < 39 {
        table[i] = table[i - 1] * 10;
        i += 1;
    }
    table
};

/// Compile-time powers of 10 from `10^0` through `10^3` for base-10000 fractional divisors.
const POW10_U16: [u16; 4] = [1, 10, 100, 1_000];

/// Tuning and safety-cap configuration for decoding `PGCOPY` binary streams.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CopyBinaryConfig {
    /// Target accumulated payload bytes per emitted Arrow [`RecordBatch`].
    pub target_batch_bytes: usize,
    /// Bomb-protection cap on any single field's byte length.
    pub max_field_bytes: usize,
    /// Optional row cap (for example `SampleRequest::max_rows`).
    pub max_rows: Option<usize>,
    /// Optional cumulative decoded Arrow output memory cap in bytes (bounded by
    /// [`unbak_core::ByteBudget`] in streaming callers using [`PgCopyStreamDecoder`]).
    pub max_decoded_bytes: Option<usize>,
}

impl Default for CopyBinaryConfig {
    fn default() -> Self {
        Self {
            target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
            max_field_bytes: MAX_FIELD_BYTES,
            max_rows: None,
            max_decoded_bytes: None,
        }
    }
}

/// Synchronously parse a PostgreSQL `COPY ... FORMAT binary` buffer into Arrow [`RecordBatch`]es
/// matching `schema`.
///
/// Callers in async contexts should prefer incremental streaming via [`PgCopyStreamDecoder`]
/// with [`unbak_core::ByteBudget`], or reserve permits from [`unbak_core::ByteBudget`] before
/// invoking this function inside `spawn_blocking`.
///
/// # Errors
/// Returns [`PgSourceError`] on empty schemas or any header, framing, type-payload, limit,
/// budget, or cancellation failure.
pub fn decode_copy_binary(
    bytes: &[u8],
    schema: &SchemaRef,
    config: CopyBinaryConfig,
    cancel: &CancellationToken,
) -> PgResult<Vec<RecordBatch>> {
    if cancel.is_cancelled() {
        return Err(PgSourceError::Core(CoreError::Cancelled));
    }

    let mut decoder = PgCopyStreamDecoder::new(schema, config)?;
    let mut batches = Vec::new();
    decoder.push_chunk_cancellable(bytes, &mut batches, cancel)?;

    if let Some(last) = decoder.finish()? {
        batches.push(last);
    }

    Ok(batches)
}

fn check_decoded_cap(live_bytes: usize, max_decoded_bytes: Option<usize>) -> PgResult<()> {
    if let Some(cap) = max_decoded_bytes
        && live_bytes > cap
    {
        return Err(PgSourceError::Core(CoreError::BudgetExceeded {
            requested: live_bytes,
            capacity: cap,
        }));
    }
    Ok(())
}

fn add_finished_batch_bytes(
    cumulative: usize,
    batch: &RecordBatch,
    max_decoded_bytes: Option<usize>,
) -> PgResult<usize> {
    let next = cumulative
        .checked_add(batch.get_array_memory_size())
        .ok_or_else(|| PgSourceError::LimitExceeded {
            offset: 0,
            reason: "decoded Arrow batch memory size overflowed usize".to_owned(),
        })?;
    check_decoded_cap(next, max_decoded_bytes)?;
    Ok(next)
}

/// Maximum carry-buffer capacity retained after draining all pending bytes (`64 KiB`).
const MAX_RETAINED_PENDING_CAPACITY: usize = 64 * 1024;

/// Row stride between cancellation checks inside the contiguous-tuple fast path.
const FAST_PATH_CANCEL_CHECK_STRIDE: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DecoderState {
    HeaderPrefix,
    HeaderExtension {
        remaining: usize,
    },
    TupleHeader,
    FieldLength {
        col_idx: usize,
    },
    FieldPayload {
        col_idx: usize,
        field_offset: usize,
        payload_len: usize,
    },
    EofTrailer {
        trailer_end_offset: usize,
    },
    StoppedAtMaxRows,
}

/// Incremental, chunk-boundary-agnostic PostgreSQL `COPY ... FORMAT binary` (`PGCOPY\n\xff\r\n\0`)
/// wire decoder.
///
/// Parses the 19-byte header, optional header extension, tuple field counts, 4-byte field lengths,
/// field payloads, and `-1` EOF trailer across arbitrary wire chunk boundaries without requiring
/// the full `PGCOPY` payload in memory. Emitted Arrow [`RecordBatch`]es are byte-identical to
/// [`decode_copy_binary`].
pub struct PgCopyStreamDecoder {
    expected_cols: usize,
    config: CopyBinaryConfig,
    target_batch_bytes: usize,
    builders: ColumnBuilders,
    pending: Vec<u8>,
    stream_offset: usize,
    total_rows: usize,
    cumulative_finished_bytes: usize,
    state: DecoderState,
}

impl PgCopyStreamDecoder {
    /// Construct a new incremental decoder for projected Arrow `schema` and `config`.
    ///
    /// # Errors
    /// Returns [`PgSourceError`] if `schema` has zero columns or contains an unsupported Arrow
    /// data type.
    pub fn new(schema: &SchemaRef, config: CopyBinaryConfig) -> PgResult<Self> {
        let expected_cols = schema.fields().len();
        if expected_cols == 0 {
            return Err(PgSourceError::Core(CoreError::data(
                "decode_copy_binary",
                "projected schema must contain at least one column",
            )));
        }
        let target_batch_bytes = config.target_batch_bytes.max(1);
        let builders = ColumnBuilders::new(schema, config, target_batch_bytes)?;
        Ok(Self {
            expected_cols,
            config,
            target_batch_bytes,
            builders,
            pending: Vec::new(),
            stream_offset: 0,
            total_rows: 0,
            cumulative_finished_bytes: 0,
            state: DecoderState::HeaderPrefix,
        })
    }

    /// Number of unparsed wire bytes currently buffered in the decoder's carry buffer.
    #[must_use]
    pub fn pending_bytes(&self) -> usize {
        self.pending.len()
    }

    /// Estimated bytes accumulated inside the active Arrow [`RecordBatch`] column builders.
    #[must_use]
    pub fn builder_estimated_bytes(&self) -> usize {
        self.builders.estimated_bytes()
    }

    /// Total live decoder working-set bytes (`pending_bytes + builder_estimated_bytes`).
    #[must_use]
    pub fn live_working_bytes(&self) -> usize {
        self.pending_bytes()
            .saturating_add(self.builder_estimated_bytes())
    }

    /// Total complete rows decoded so far across emitted and in-progress batches.
    #[must_use]
    pub fn total_rows(&self) -> usize {
        self.total_rows
    }

    /// Returns `true` once `config.max_rows` has been reached and further wire chunks can be
    /// ignored.
    #[must_use]
    pub fn is_stopped_at_max_rows(&self) -> bool {
        matches!(self.state, DecoderState::StoppedAtMaxRows)
    }

    /// Feed the next wire byte chunk into the decoder while observing `cancel` between tuples so
    /// offloaded `spawn_blocking` chunks abort promptly with [`CoreError::Cancelled`].
    ///
    /// # Errors
    /// Returns [`PgSourceError::Core`] with [`CoreError::Cancelled`] if `cancel` is triggered, or
    /// any header, framing, payload, limit, or budget violation.
    pub fn push_chunk_cancellable(
        &mut self,
        chunk: &[u8],
        out: &mut Vec<RecordBatch>,
        cancel: &CancellationToken,
    ) -> PgResult<()> {
        if cancel.is_cancelled() {
            return Err(PgSourceError::Core(CoreError::Cancelled));
        }
        if chunk.is_empty() {
            return Ok(());
        }
        if matches!(self.state, DecoderState::StoppedAtMaxRows) {
            return Ok(());
        }
        if let DecoderState::EofTrailer { trailer_end_offset } = self.state {
            return Err(PgSourceError::MalformedTuple {
                row_index: self.total_rows,
                offset: trailer_end_offset,
                reason: "unexpected trailing bytes after PGCOPY EOF trailer".to_owned(),
            });
        }

        let mut chunk_pos = 0usize;

        if !self.pending.is_empty() {
            let needed = self
                .token_bytes_needed()
                .ok_or(PgSourceError::UnexpectedEof {
                    offset: self.stream_offset,
                    reason: "unexpected buffered bytes for current decoder state",
                })?;
            let missing = needed.saturating_sub(self.pending.len());
            if chunk.len() < missing {
                self.pending.extend_from_slice(chunk);
                return Ok(());
            }

            if missing > 0 {
                let prefix = chunk.get(..missing).ok_or(PgSourceError::UnexpectedEof {
                    offset: self.stream_offset,
                    reason: "chunk prefix out of bounds",
                })?;
                self.pending.extend_from_slice(prefix);
                chunk_pos = missing;
            }

            let pending = std::mem::take(&mut self.pending);
            let mut pending_cursor = 0usize;
            let res = self.step_once(&pending, &mut pending_cursor, out, cancel);
            self.pending = pending;
            self.clear_pending();
            res?;
        }

        let remaining_chunk = chunk.get(chunk_pos..).unwrap_or(&[]);
        let mut cursor = 0usize;
        self.drain_available(remaining_chunk, &mut cursor, out, cancel)?;

        if !matches!(self.state, DecoderState::StoppedAtMaxRows)
            && let Some(tail) = remaining_chunk.get(cursor..)
            && !tail.is_empty()
        {
            self.pending.extend_from_slice(tail);
        }

        Ok(())
    }

    /// Signal end-of-stream on the wire input, validating that the stream terminated cleanly at
    /// the `-1` EOF trailer (or `max_rows` cutoff) and flushing any remaining buffered rows.
    ///
    /// # Errors
    /// Returns [`PgSourceError::UnexpectedEof`] if the wire stream ended mid-header, mid-tuple,
    /// or mid-field, or [`PgSourceError`] if flushing the final batch fails.
    pub fn finish(&mut self) -> PgResult<Option<RecordBatch>> {
        match self.state {
            DecoderState::HeaderPrefix => {
                return Err(PgSourceError::UnexpectedEof {
                    offset: 0,
                    reason: "buffer shorter than 19-byte PGCOPY header",
                });
            }
            DecoderState::HeaderExtension { .. } => {
                return Err(PgSourceError::UnexpectedEof {
                    offset: PGCOPY_HEADER_LEN,
                    reason: "truncated PGCOPY header extension area",
                });
            }
            DecoderState::TupleHeader => {
                if self.config.max_rows.is_none_or(|lim| self.total_rows < lim) {
                    return Err(PgSourceError::UnexpectedEof {
                        offset: self.stream_offset,
                        reason: "tuple field count",
                    });
                }
                self.state = DecoderState::StoppedAtMaxRows;
            }
            DecoderState::FieldLength { .. } => {
                return Err(PgSourceError::UnexpectedEof {
                    offset: self.stream_offset,
                    reason: "field byte length",
                });
            }
            DecoderState::FieldPayload { .. } => {
                return Err(PgSourceError::UnexpectedEof {
                    offset: self.stream_offset,
                    reason: "truncated field payload",
                });
            }
            DecoderState::EofTrailer { .. } | DecoderState::StoppedAtMaxRows => {}
        }

        self.clear_pending();

        if self.builders.row_count() > 0 {
            let batch = self.builders.finish_batch(None)?;
            self.cumulative_finished_bytes = add_finished_batch_bytes(
                self.cumulative_finished_bytes,
                &batch,
                self.config.max_decoded_bytes,
            )?;
            return Ok(Some(batch));
        }

        self.builders.release_unused();
        Ok(None)
    }

    #[inline]
    fn advance_cursor(&mut self, cursor: &mut usize, len: usize) -> PgResult<()> {
        *cursor = cursor
            .checked_add(len)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: self.stream_offset,
                reason: "input buffer offset overflow",
            })?;
        self.stream_offset =
            self.stream_offset
                .checked_add(len)
                .ok_or(PgSourceError::UnexpectedEof {
                    offset: self.stream_offset,
                    reason: "stream offset overflow",
                })?;
        Ok(())
    }

    fn clear_pending(&mut self) {
        self.pending.clear();
        if self.pending.capacity() > MAX_RETAINED_PENDING_CAPACITY * 4 {
            self.pending.shrink_to(MAX_RETAINED_PENDING_CAPACITY);
        }
    }

    fn token_bytes_needed(&self) -> Option<usize> {
        match self.state {
            DecoderState::HeaderPrefix => Some(PGCOPY_HEADER_LEN),
            DecoderState::TupleHeader => Some(2),
            DecoderState::FieldLength { .. } => Some(4),
            DecoderState::FieldPayload { payload_len, .. } => Some(payload_len),
            DecoderState::HeaderExtension { .. }
            | DecoderState::EofTrailer { .. }
            | DecoderState::StoppedAtMaxRows => None,
        }
    }

    fn drain_available(
        &mut self,
        input: &[u8],
        cursor: &mut usize,
        out: &mut Vec<RecordBatch>,
        cancel: &CancellationToken,
    ) -> PgResult<()> {
        loop {
            if matches!(self.state, DecoderState::TupleHeader)
                && !self.drain_contiguous_tuples(input, cursor, out, cancel)?
            {
                break;
            }
            if !self.step_once(input, cursor, out, cancel)? {
                break;
            }
        }
        Ok(())
    }

    /// Fast path for decoding complete contiguous tuples directly from `input` while `self.state`
    /// is `DecoderState::TupleHeader`.
    ///
    /// Returns `Ok(false)` when `input` has been drained down to an incomplete token (with
    /// `self.state`, `*cursor`, and `self.stream_offset` committed for tail carry) or when
    /// `config.max_rows` has been reached. Returns `Ok(true)` when control should hand off to
    /// `step_once` (for example on `EofTrailer`, `MAX_ROWS_PER_STREAM`, or `stream_offset` near
    /// `usize::MAX`).
    #[expect(clippy::too_many_lines)]
    fn drain_contiguous_tuples(
        &mut self,
        input: &[u8],
        cursor: &mut usize,
        out: &mut Vec<RecordBatch>,
        cancel: &CancellationToken,
    ) -> PgResult<bool> {
        let row_limit = self
            .config
            .max_rows
            .map_or(MAX_ROWS_PER_STREAM, |limit| limit.min(MAX_ROWS_PER_STREAM));

        let start_cursor = *cursor;
        let initial_rest = input.get(start_cursor..).unwrap_or(&[]);
        let base_stream_offset = self.stream_offset;
        if base_stream_offset.checked_add(initial_rest.len()).is_none() {
            return Ok(true);
        }

        let initial_rest_len = initial_rest.len();
        let mut rest = initial_rest;
        let expected_cols_i16 = i16::try_from(self.expected_cols).ok();
        let max_field_bytes = self.config.max_field_bytes;
        let mut rows_in_fast_loop = 0usize;

        while self.total_rows < row_limit {
            if rows_in_fast_loop & (FAST_PATH_CANCEL_CHECK_STRIDE - 1) == 0 && cancel.is_cancelled()
            {
                let consumed = initial_rest_len - rest.len();
                *cursor = start_cursor + consumed;
                self.stream_offset = base_stream_offset + consumed;
                return Err(PgSourceError::Core(CoreError::Cancelled));
            }

            let Some((raw_hdr, after_hdr)) = rest.split_first_chunk::<2>() else {
                let consumed = initial_rest_len - rest.len();
                *cursor = start_cursor + consumed;
                self.stream_offset = base_stream_offset + consumed;
                return Ok(false);
            };
            let tuple_offset = base_stream_offset + (initial_rest_len - rest.len());
            let field_count = i16::from_be_bytes(*raw_hdr);
            rest = after_hdr;

            if expected_cols_i16 != Some(field_count) {
                let consumed = initial_rest_len - rest.len();
                *cursor = start_cursor + consumed;
                self.stream_offset = base_stream_offset + consumed;
                if field_count == -1 {
                    self.state = DecoderState::EofTrailer {
                        trailer_end_offset: self.stream_offset,
                    };
                    return Ok(true);
                }
                if field_count < -1 {
                    return Err(PgSourceError::MalformedTuple {
                        row_index: self.total_rows,
                        offset: tuple_offset,
                        reason: format!("invalid negative tuple field count ({field_count})"),
                    });
                }
                let field_count_usize =
                    usize::try_from(field_count).map_err(|_| PgSourceError::MalformedTuple {
                        row_index: self.total_rows,
                        offset: tuple_offset,
                        reason: "tuple field count conversion failed".to_owned(),
                    })?;
                return Err(PgSourceError::MalformedTuple {
                    row_index: self.total_rows,
                    offset: tuple_offset,
                    reason: format!(
                        "tuple field count ({field_count_usize}) does not match projected schema column count ({})",
                        self.expected_cols
                    ),
                });
            }

            let row_index = self.total_rows;
            let mut row_estimated_bytes = 0usize;

            for (col_idx, slot) in self.builders.slots.iter_mut().enumerate() {
                let Some((raw_len, after_len)) = rest.split_first_chunk::<4>() else {
                    self.builders.estimated_bytes = self
                        .builders
                        .estimated_bytes
                        .saturating_add(row_estimated_bytes);
                    let consumed = initial_rest_len - rest.len();
                    *cursor = start_cursor + consumed;
                    self.stream_offset = base_stream_offset + consumed;
                    self.state = DecoderState::FieldLength { col_idx };
                    return Ok(false);
                };
                let field_offset = base_stream_offset + (initial_rest_len - rest.len());
                let field_len = i32::from_be_bytes(*raw_len);
                rest = after_len;

                if field_len == -1 {
                    slot.append_null(col_idx, row_index, field_offset)?;
                    row_estimated_bytes = row_estimated_bytes.saturating_add(1);
                    continue;
                }
                if field_len < -1 {
                    return Err(PgSourceError::MalformedField {
                        row_index,
                        col_index: col_idx,
                        column: slot.name.clone(),
                        offset: field_offset,
                        reason: format!("invalid negative field length ({field_len})"),
                    });
                }
                let len_usize =
                    usize::try_from(field_len).map_err(|_| PgSourceError::MalformedField {
                        row_index,
                        col_index: col_idx,
                        column: slot.name.clone(),
                        offset: field_offset,
                        reason: "field length exceeds usize".to_owned(),
                    })?;
                if len_usize > max_field_bytes {
                    return Err(PgSourceError::LimitExceeded {
                        offset: field_offset,
                        reason: format!(
                            "field byte length ({len_usize}) exceeds max_field_bytes ({max_field_bytes})"
                        ),
                    });
                }

                let Some((payload, after_payload)) = rest.split_at_checked(len_usize) else {
                    let after_len_offset = base_stream_offset + (initial_rest_len - rest.len());
                    if after_len_offset.checked_add(len_usize).is_none() {
                        return Err(PgSourceError::UnexpectedEof {
                            offset: after_len_offset,
                            reason: "field length addition overflowed buffer bounds",
                        });
                    }
                    self.builders.estimated_bytes = self
                        .builders
                        .estimated_bytes
                        .saturating_add(row_estimated_bytes);
                    let consumed = initial_rest_len - rest.len();
                    *cursor = start_cursor + consumed;
                    self.stream_offset = after_len_offset;
                    self.state = DecoderState::FieldPayload {
                        col_idx,
                        field_offset,
                        payload_len: len_usize,
                    };
                    return Ok(false);
                };

                slot.append_value(col_idx, payload, row_index, field_offset)?;
                rest = after_payload;
                row_estimated_bytes = row_estimated_bytes.saturating_add(len_usize.max(8));
            }

            self.builders.estimated_bytes = self
                .builders
                .estimated_bytes
                .saturating_add(row_estimated_bytes);
            self.builders.row_count = self.builders.row_count.saturating_add(1);

            check_decoded_cap(
                self.cumulative_finished_bytes
                    .saturating_add(self.builders.estimated_bytes()),
                self.config.max_decoded_bytes,
            )?;

            self.total_rows =
                self.total_rows
                    .checked_add(1)
                    .ok_or_else(|| PgSourceError::LimitExceeded {
                        offset: base_stream_offset + (initial_rest_len - rest.len()),
                        reason: "row count overflow".to_owned(),
                    })?;

            if self.builders.estimated_bytes() >= self.target_batch_bytes {
                let next_budget = self.next_batch_budget();
                let batch = self.builders.finish_batch(next_budget)?;
                self.cumulative_finished_bytes = add_finished_batch_bytes(
                    self.cumulative_finished_bytes,
                    &batch,
                    self.config.max_decoded_bytes,
                )?;
                out.push(batch);
            }

            rows_in_fast_loop += 1;
        }

        let consumed = initial_rest_len - rest.len();
        *cursor = start_cursor + consumed;
        self.stream_offset = base_stream_offset + consumed;

        if self
            .config
            .max_rows
            .is_some_and(|limit| self.total_rows >= limit)
        {
            self.state = DecoderState::StoppedAtMaxRows;
            return Ok(false);
        }

        Ok(true)
    }

    #[inline]
    fn step_once(
        &mut self,
        input: &[u8],
        cursor: &mut usize,
        out: &mut Vec<RecordBatch>,
        cancel: &CancellationToken,
    ) -> PgResult<bool> {
        match self.state {
            DecoderState::HeaderPrefix => self.step_header_prefix(input, cursor),
            DecoderState::HeaderExtension { remaining } => {
                self.step_header_extension(input, cursor, remaining)
            }
            DecoderState::TupleHeader => {
                if cancel.is_cancelled() {
                    return Err(PgSourceError::Core(CoreError::Cancelled));
                }
                self.step_tuple_header(input, cursor)
            }
            DecoderState::FieldLength { col_idx } => {
                self.step_field_length(input, cursor, col_idx, out)
            }
            DecoderState::FieldPayload {
                col_idx,
                field_offset,
                payload_len,
            } => self.step_field_payload(input, cursor, col_idx, field_offset, payload_len, out),
            DecoderState::EofTrailer { trailer_end_offset } => {
                if *cursor < input.len() {
                    return Err(PgSourceError::MalformedTuple {
                        row_index: self.total_rows,
                        offset: trailer_end_offset,
                        reason: "unexpected trailing bytes after PGCOPY EOF trailer".to_owned(),
                    });
                }
                Ok(false)
            }
            DecoderState::StoppedAtMaxRows => Ok(false),
        }
    }

    fn step_header_prefix(&mut self, input: &[u8], cursor: &mut usize) -> PgResult<bool> {
        if input.len().saturating_sub(*cursor) < PGCOPY_HEADER_LEN {
            return Ok(false);
        }
        let start = *cursor;
        let end = start
            .checked_add(PGCOPY_HEADER_LEN)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: 0,
                reason: "buffer shorter than 19-byte PGCOPY header",
            })?;
        let header = input.get(start..end).ok_or(PgSourceError::UnexpectedEof {
            offset: 0,
            reason: "buffer shorter than 19-byte PGCOPY header",
        })?;
        let ext_len = validate_pgcopy_header_prefix(header)?;
        self.advance_cursor(cursor, PGCOPY_HEADER_LEN)?;
        self.state = if ext_len > 0 {
            DecoderState::HeaderExtension { remaining: ext_len }
        } else {
            DecoderState::TupleHeader
        };
        Ok(true)
    }

    fn step_header_extension(
        &mut self,
        input: &[u8],
        cursor: &mut usize,
        remaining: usize,
    ) -> PgResult<bool> {
        let avail = input.len().saturating_sub(*cursor);
        if avail == 0 {
            return Ok(false);
        }
        let skip = remaining.min(avail);
        self.advance_cursor(cursor, skip)?;
        let next_rem = remaining - skip;
        if next_rem == 0 {
            self.state = DecoderState::TupleHeader;
            Ok(true)
        } else {
            self.state = DecoderState::HeaderExtension {
                remaining: next_rem,
            };
            Ok(false)
        }
    }

    #[inline]
    fn step_tuple_header(&mut self, input: &[u8], cursor: &mut usize) -> PgResult<bool> {
        if let Some(limit) = self.config.max_rows
            && self.total_rows >= limit
        {
            self.state = DecoderState::StoppedAtMaxRows;
            return Ok(true);
        }
        if input.len().saturating_sub(*cursor) < 2 {
            return Ok(false);
        }
        let tuple_offset = self.stream_offset;
        let end = cursor.checked_add(2).ok_or(PgSourceError::UnexpectedEof {
            offset: tuple_offset,
            reason: "tuple field count",
        })?;
        let raw = input
            .get(*cursor..end)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: tuple_offset,
                reason: "tuple field count",
            })?;
        let field_count = i16::from_be_bytes([raw[0], raw[1]]);
        self.advance_cursor(cursor, 2)?;

        if field_count == -1 {
            self.state = DecoderState::EofTrailer {
                trailer_end_offset: self.stream_offset,
            };
            return Ok(true);
        }
        if field_count < -1 {
            return Err(PgSourceError::MalformedTuple {
                row_index: self.total_rows,
                offset: tuple_offset,
                reason: format!("invalid negative tuple field count ({field_count})"),
            });
        }
        let field_count_usize =
            usize::try_from(field_count).map_err(|_| PgSourceError::MalformedTuple {
                row_index: self.total_rows,
                offset: tuple_offset,
                reason: "tuple field count conversion failed".to_owned(),
            })?;
        if field_count_usize != self.expected_cols {
            return Err(PgSourceError::MalformedTuple {
                row_index: self.total_rows,
                offset: tuple_offset,
                reason: format!(
                    "tuple field count ({field_count_usize}) does not match projected schema column count ({})",
                    self.expected_cols
                ),
            });
        }
        if self.total_rows >= MAX_ROWS_PER_STREAM {
            return Err(PgSourceError::LimitExceeded {
                offset: tuple_offset,
                reason: format!("stream row count exceeded cap ({MAX_ROWS_PER_STREAM})"),
            });
        }
        self.state = DecoderState::FieldLength { col_idx: 0 };
        Ok(true)
    }

    #[inline]
    fn step_field_length(
        &mut self,
        input: &[u8],
        cursor: &mut usize,
        col_idx: usize,
        out: &mut Vec<RecordBatch>,
    ) -> PgResult<bool> {
        if input.len().saturating_sub(*cursor) < 4 {
            return Ok(false);
        }
        let field_offset = self.stream_offset;
        let end = cursor.checked_add(4).ok_or(PgSourceError::UnexpectedEof {
            offset: field_offset,
            reason: "field byte length",
        })?;
        let raw = input
            .get(*cursor..end)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: field_offset,
                reason: "field byte length",
            })?;
        let field_len = i32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]);
        self.advance_cursor(cursor, 4)?;

        if field_len == -1 {
            self.builders
                .append_null(col_idx, self.total_rows, field_offset)?;
            self.advance_column(col_idx, out)?;
            return Ok(true);
        }
        if field_len < -1 {
            return Err(PgSourceError::MalformedField {
                row_index: self.total_rows,
                col_index: col_idx,
                column: self.builders.column_name(col_idx).to_owned(),
                offset: field_offset,
                reason: format!("invalid negative field length ({field_len})"),
            });
        }
        let len_usize = usize::try_from(field_len).map_err(|_| PgSourceError::MalformedField {
            row_index: self.total_rows,
            col_index: col_idx,
            column: self.builders.column_name(col_idx).to_owned(),
            offset: field_offset,
            reason: "field length exceeds usize".to_owned(),
        })?;
        if len_usize > self.config.max_field_bytes {
            return Err(PgSourceError::LimitExceeded {
                offset: field_offset,
                reason: format!(
                    "field byte length ({len_usize}) exceeds max_field_bytes ({})",
                    self.config.max_field_bytes
                ),
            });
        }
        if self.stream_offset.checked_add(len_usize).is_none() {
            return Err(PgSourceError::UnexpectedEof {
                offset: self.stream_offset,
                reason: "field length addition overflowed buffer bounds",
            });
        }
        self.state = DecoderState::FieldPayload {
            col_idx,
            field_offset,
            payload_len: len_usize,
        };
        Ok(true)
    }

    #[inline]
    fn step_field_payload(
        &mut self,
        input: &[u8],
        cursor: &mut usize,
        col_idx: usize,
        field_offset: usize,
        payload_len: usize,
        out: &mut Vec<RecordBatch>,
    ) -> PgResult<bool> {
        if input.len().saturating_sub(*cursor) < payload_len {
            return Ok(false);
        }
        let end = cursor
            .checked_add(payload_len)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: self.stream_offset,
                reason: "field length addition overflowed buffer bounds",
            })?;
        let payload = input
            .get(*cursor..end)
            .ok_or(PgSourceError::UnexpectedEof {
                offset: self.stream_offset,
                reason: "truncated field payload",
            })?;
        self.builders
            .append_value(col_idx, payload, self.total_rows, field_offset)?;
        self.advance_cursor(cursor, payload_len)?;
        self.advance_column(col_idx, out)?;
        Ok(true)
    }

    fn advance_column(&mut self, col_idx: usize, out: &mut Vec<RecordBatch>) -> PgResult<()> {
        if col_idx + 1 < self.expected_cols {
            self.state = DecoderState::FieldLength {
                col_idx: col_idx + 1,
            };
            return Ok(());
        }

        check_decoded_cap(
            self.cumulative_finished_bytes
                .saturating_add(self.builders.estimated_bytes()),
            self.config.max_decoded_bytes,
        )?;

        self.total_rows =
            self.total_rows
                .checked_add(1)
                .ok_or_else(|| PgSourceError::LimitExceeded {
                    offset: self.stream_offset,
                    reason: "row count overflow".to_owned(),
                })?;

        if self.builders.estimated_bytes() >= self.target_batch_bytes {
            let next_budget = self.next_batch_budget();
            let batch = self.builders.finish_batch(next_budget)?;
            self.cumulative_finished_bytes = add_finished_batch_bytes(
                self.cumulative_finished_bytes,
                &batch,
                self.config.max_decoded_bytes,
            )?;
            out.push(batch);
        }

        self.state = DecoderState::TupleHeader;
        Ok(())
    }

    fn next_batch_budget(&self) -> Option<NextBatchBudget> {
        let remaining_rows = self
            .config
            .max_rows
            .map(|limit| limit.saturating_sub(self.total_rows));
        if remaining_rows == Some(0) {
            return None;
        }
        let (max_bytes, strict_total_cap) = match self.config.max_decoded_bytes {
            Some(cap) => {
                let used = self
                    .cumulative_finished_bytes
                    .saturating_add(self.builders.estimated_bytes());
                let rem = cap.saturating_sub(used);
                (self.target_batch_bytes.min(rem), true)
            }
            None => (self.target_batch_bytes, false),
        };
        if max_bytes == 0 {
            return None;
        }
        Some(NextBatchBudget {
            max_rows: remaining_rows,
            max_bytes,
            strict_total_cap,
        })
    }
}

#[cfg(any(test, feature = "test-support"))]
pub(crate) fn encode_copy_binary_header(out: &mut Vec<u8>) {
    write_pgcopy_header(out);
}

#[cfg(any(test, feature = "test-support"))]
pub(crate) fn encode_copy_binary_tuples(batch: &RecordBatch, out: &mut Vec<u8>) -> PgResult<()> {
    let schema = batch.schema();
    let col_count =
        i16::try_from(schema.fields().len()).map_err(|_| PgSourceError::LimitExceeded {
            offset: out.len(),
            reason: "column count exceeds PGCOPY i16 maximum".to_owned(),
        })?;
    let logical_types: Vec<LogicalType> = schema
        .fields()
        .iter()
        .map(|f| LogicalType::from_arrow_field(f).map_err(PgSourceError::Type))
        .collect::<PgResult<Vec<_>>>()?;

    for row_idx in 0..batch.num_rows() {
        out.extend_from_slice(&col_count.to_be_bytes());
        for (col_idx, logical) in logical_types.iter().enumerate() {
            let col = batch.column(col_idx);
            let col_name = schema.field(col_idx).name();
            encode_cell(out, col.as_ref(), logical, row_idx, col_idx, col_name)?;
        }
    }
    Ok(())
}

#[cfg(any(test, feature = "test-support"))]
pub(crate) fn encode_copy_binary_trailer(out: &mut Vec<u8>) {
    out.extend_from_slice(&(-1_i16).to_be_bytes());
}

/// Encode a single Arrow [`RecordBatch`] into genuine PostgreSQL `COPY ... FORMAT binary` bytes.
///
/// # Errors
/// Returns [`PgSourceError`] if any column has an unsupported Arrow type or out-of-range value.
#[cfg(any(test, feature = "test-support"))]
pub fn encode_copy_binary_batch(batch: &RecordBatch) -> PgResult<Vec<u8>> {
    encode_copy_binary(std::slice::from_ref(batch))
}

/// Encode a slice of Arrow [`RecordBatch`]es (sharing the same schema) into genuine PostgreSQL
/// `COPY ... FORMAT binary` bytes (`PGCOPY\n\xff\r\n\0` header + tuples + `-1` trailer).
///
/// # Errors
/// Returns [`PgSourceError`] if batches have mismatched schemas, unsupported Arrow types, or
/// out-of-range values.
#[cfg(any(test, feature = "test-support"))]
pub fn encode_copy_binary(batches: &[RecordBatch]) -> PgResult<Vec<u8>> {
    let mut out = Vec::with_capacity(PGCOPY_HEADER_LEN + 2);
    write_pgcopy_header(&mut out);

    if let Some(first) = batches.first() {
        let schema = first.schema();
        let col_count =
            i16::try_from(schema.fields().len()).map_err(|_| PgSourceError::LimitExceeded {
                offset: out.len(),
                reason: "column count exceeds PGCOPY i16 maximum".to_owned(),
            })?;
        let logical_types: Vec<LogicalType> = schema
            .fields()
            .iter()
            .map(|f| LogicalType::from_arrow_field(f).map_err(PgSourceError::Type))
            .collect::<PgResult<Vec<_>>>()?;

        for batch in batches {
            if batch.schema().fields().len() != schema.fields().len() {
                return Err(PgSourceError::MalformedTuple {
                    row_index: 0,
                    offset: out.len(),
                    reason: "batch schema column count mismatch during PGCOPY encoding".to_owned(),
                });
            }

            for row_idx in 0..batch.num_rows() {
                out.extend_from_slice(&col_count.to_be_bytes());
                for (col_idx, logical) in logical_types.iter().enumerate() {
                    let col = batch.column(col_idx);
                    let col_name = schema.field(col_idx).name();
                    encode_cell(&mut out, col.as_ref(), logical, row_idx, col_idx, col_name)?;
                }
            }
        }
    }

    // 16-bit trailer `-1` signals EOF.
    out.extend_from_slice(&(-1_i16).to_be_bytes());
    Ok(out)
}

/// Decode a PostgreSQL binary `numeric` wire payload (`ndigits`, `weight`, `sign`, `dscale`,
/// base-10000 digits) into an Arrow `Decimal128` unscaled `i128` value at `(precision, scale)`.
///
/// # Errors
/// Returns [`PgSourceError::MalformedField`] if the payload is truncated, has an invalid length,
/// carries `NaN`/`Infinity`, contains a base-10000 digit `>= 10_000`, overflows `precision`, or
/// would lose non-zero fractional digits beyond `scale`.
pub fn decode_pg_numeric(
    payload: &[u8],
    precision: u8,
    scale: i8,
    row_index: usize,
    col_index: usize,
    column: &str,
    offset: usize,
) -> PgResult<i128> {
    let max_magnitude =
        max_decimal128_magnitude(precision).ok_or_else(|| PgSourceError::MalformedField {
            row_index,
            col_index,
            column: column.to_owned(),
            offset,
            reason: format!("invalid Decimal128 precision ({precision})"),
        })?;
    decode_pg_numeric_with_max(
        payload,
        precision,
        scale,
        max_magnitude,
        row_index,
        col_index,
        column,
        offset,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal numeric decoder mirrors decode_pg_numeric metadata plus cached precision bound"
)]
fn decode_pg_numeric_with_max(
    payload: &[u8],
    precision: u8,
    scale: i8,
    max_magnitude: u128,
    row_index: usize,
    col_index: usize,
    column: &str,
    offset: usize,
) -> PgResult<i128> {
    let field_err = |reason: String| PgSourceError::MalformedField {
        row_index,
        col_index,
        column: column.to_owned(),
        offset,
        reason,
    };

    let (ndigits, weight, is_negative) =
        parse_numeric_header(payload, row_index, col_index, column, offset)?;
    if ndigits == 0 {
        return Ok(0);
    }

    let mut acc: u128 = 0;
    let mut last_exp10: Option<usize> = None;
    let target_scale = i32::from(scale);

    for i in 0..usize::from(ndigits) {
        let d_off = 8 + i * 2;
        let d_slice = payload
            .get(d_off..d_off + 2)
            .ok_or_else(|| field_err("truncated numeric digit".to_owned()))?;
        let digit = u16::from_be_bytes([d_slice[0], d_slice[1]]);
        if digit >= 10_000 {
            return Err(field_err(format!(
                "numeric base-10000 digit at index {i} out of range 0..=9999"
            )));
        }

        let i_i32 =
            i32::try_from(i).map_err(|_| field_err("numeric digit index overflow".to_owned()))?;
        let group_weight = i32::from(weight)
            .checked_sub(i_i32)
            .ok_or_else(|| field_err("numeric weight underflow".to_owned()))?;
        let exp10 = group_weight
            .checked_mul(4)
            .and_then(|w| w.checked_add(target_scale))
            .ok_or_else(|| field_err("numeric exponent overflow".to_owned()))?;

        if exp10 >= 0 {
            let exp_usize = usize::try_from(exp10)
                .map_err(|_| field_err("numeric exponent conversion failed".to_owned()))?;
            if last_exp10.is_none() {
                if digit == 0 {
                    continue;
                }
                if exp_usize > 38 {
                    return Err(field_err(
                        "numeric value overflows Decimal128 precision".to_owned(),
                    ));
                }
                acc = u128::from(digit);
            } else {
                acc = acc
                    .checked_mul(10_000)
                    .and_then(|v| v.checked_add(u128::from(digit)))
                    .ok_or_else(|| field_err("numeric accumulation overflowed u128".to_owned()))?;
            }
            last_exp10 = Some(exp_usize);
        } else if exp10 > -4 {
            if digit == 0 {
                continue;
            }
            if let Some(rem_exp) = last_exp10.take() {
                acc = acc
                    .checked_mul(POW10_U128[rem_exp])
                    .ok_or_else(|| field_err("numeric digit scaling overflowed u128".to_owned()))?;
            }
            let shift = usize::try_from(-exp10)
                .map_err(|_| field_err("numeric fractional shift failed".to_owned()))?;
            let divisor = POW10_U16[shift];
            if !digit.is_multiple_of(divisor) {
                return Err(field_err(format!(
                    "numeric value has non-zero fractional digits beyond target scale ({scale})"
                )));
            }
            acc = acc
                .checked_add(u128::from(digit / divisor))
                .ok_or_else(|| field_err("numeric accumulation overflowed u128".to_owned()))?;
        } else if digit != 0 {
            return Err(field_err(format!(
                "numeric value has non-zero fractional digits beyond target scale ({scale})"
            )));
        }
    }

    if let Some(rem_exp) = last_exp10 {
        acc = acc
            .checked_mul(POW10_U128[rem_exp])
            .ok_or_else(|| field_err("numeric digit scaling overflowed u128".to_owned()))?;
    }

    if acc > max_magnitude {
        return Err(field_err(format!(
            "numeric magnitude exceeds Decimal128({precision}, {scale}) bounds"
        )));
    }

    let signed =
        i128::try_from(acc).map_err(|_| field_err("numeric magnitude exceeds i128".to_owned()))?;
    if is_negative {
        signed
            .checked_neg()
            .ok_or_else(|| field_err("numeric negation overflowed i128".to_owned()))
    } else {
        Ok(signed)
    }
}

/// Encode an Arrow `Decimal128` unscaled `i128` value with `scale >= 0` into canonical PostgreSQL
/// binary `numeric` wire bytes.
///
/// # Errors
/// Returns [`PgSourceError::MalformedField`] if `scale < 0` or `scale > 38`.
#[cfg(any(test, feature = "test-support"))]
pub fn encode_pg_numeric(value: i128, scale: i8) -> PgResult<Vec<u8>> {
    if !(0..=38).contains(&scale) {
        return Err(PgSourceError::MalformedField {
            row_index: 0,
            col_index: 0,
            column: "<numeric>".to_owned(),
            offset: 0,
            reason: format!("unsupported Decimal128 scale ({scale}) for PostgreSQL numeric"),
        });
    }
    let dscale = u16::try_from(scale).unwrap_or(0);

    if value == 0 {
        let mut out = Vec::with_capacity(8);
        out.extend_from_slice(&0_u16.to_be_bytes());
        out.extend_from_slice(&0_i16.to_be_bytes());
        out.extend_from_slice(&PG_NUMERIC_POS.to_be_bytes());
        out.extend_from_slice(&dscale.to_be_bytes());
        return Ok(out);
    }

    let sign = if value < 0 {
        PG_NUMERIC_NEG
    } else {
        PG_NUMERIC_POS
    };
    let mag = value.unsigned_abs();
    let scale_usize = usize::from(dscale);

    // Format magnitude into decimal ASCII digits without risk of u128 overflow even at scale=38.
    let raw_digits = mag.to_string();
    let raw_bytes = raw_digits.as_bytes();

    // Split into integer digit string and fractional digit string of exact length `scale_usize`.
    let (int_digits, frac_digits): (Vec<u8>, Vec<u8>) = if scale_usize == 0 {
        (raw_bytes.to_vec(), Vec::new())
    } else if raw_bytes.len() <= scale_usize {
        let mut frac = vec![b'0'; scale_usize - raw_bytes.len()];
        frac.extend_from_slice(raw_bytes);
        (Vec::new(), frac)
    } else {
        let split = raw_bytes.len() - scale_usize;
        (raw_bytes[..split].to_vec(), raw_bytes[split..].to_vec())
    };

    // Pad integer part on the left to a multiple of 4 digits.
    let int_pad = (4 - (int_digits.len() % 4)) % 4;
    let mut int_padded = vec![b'0'; int_pad];
    int_padded.extend_from_slice(&int_digits);
    let int_groups = int_padded.len() / 4;

    // Pad fractional part on the right to a multiple of 4 digits.
    let frac_pad = (4 - (frac_digits.len() % 4)) % 4;
    let mut frac_padded = frac_digits;
    frac_padded.resize(frac_padded.len() + frac_pad, b'0');

    let mut groups: Vec<u16> = Vec::with_capacity(int_groups + frac_padded.len() / 4);
    for &chunk in int_padded.as_chunks::<4>().0 {
        groups.push(parse_four_ascii_digits(chunk));
    }
    for &chunk in frac_padded.as_chunks::<4>().0 {
        groups.push(parse_four_ascii_digits(chunk));
    }

    // Weight of `groups[0]` is `int_groups - 1`.
    let mut weight = i32::try_from(int_groups)
        .unwrap_or(0)
        .checked_sub(1)
        .unwrap_or(-1);

    // Strip leading zero base-10000 groups, decrementing weight accordingly.
    let leading_zeros = groups.iter().take_while(|&&g| g == 0).count();
    let leading_zeros_i32 = i32::try_from(leading_zeros).unwrap_or(0);
    weight -= leading_zeros_i32;
    let trimmed = &groups[leading_zeros..];

    // Strip trailing zero base-10000 groups.
    let trailing_zeros = trimmed.iter().rev().take_while(|&&g| g == 0).count();
    let canonical = &trimmed[..trimmed.len() - trailing_zeros];

    let ndigits = u16::try_from(canonical.len()).map_err(|_| PgSourceError::LimitExceeded {
        offset: 0,
        reason: "encoded numeric digit count overflowed u16".to_owned(),
    })?;
    let weight_i16 = i16::try_from(weight).map_err(|_| PgSourceError::LimitExceeded {
        offset: 0,
        reason: "encoded numeric weight overflowed i16".to_owned(),
    })?;

    let mut out = Vec::with_capacity(8 + canonical.len() * 2);
    out.extend_from_slice(&ndigits.to_be_bytes());
    out.extend_from_slice(&weight_i16.to_be_bytes());
    out.extend_from_slice(&sign.to_be_bytes());
    out.extend_from_slice(&dscale.to_be_bytes());
    for &g in canonical {
        out.extend_from_slice(&g.to_be_bytes());
    }
    Ok(out)
}

fn parse_numeric_header(
    payload: &[u8],
    row_index: usize,
    col_index: usize,
    column: &str,
    offset: usize,
) -> PgResult<(u16, i16, bool)> {
    let field_err = |reason: String| PgSourceError::MalformedField {
        row_index,
        col_index,
        column: column.to_owned(),
        offset,
        reason,
    };

    if payload.len() < 8 {
        return Err(field_err(
            "numeric payload shorter than 8-byte header".to_owned(),
        ));
    }

    let ndigits_raw = i16::from_be_bytes([payload[0], payload[1]]);
    if ndigits_raw < 0 {
        return Err(field_err("numeric ndigits must be non-negative".to_owned()));
    }
    let ndigits =
        u16::try_from(ndigits_raw).map_err(|_| field_err("invalid ndigits".to_owned()))?;
    if ndigits > MAX_NUMERIC_DIGITS {
        return Err(PgSourceError::LimitExceeded {
            offset,
            reason: format!("numeric ndigits ({ndigits}) exceeds cap ({MAX_NUMERIC_DIGITS})"),
        });
    }

    let weight = i16::from_be_bytes([payload[2], payload[3]]);
    let sign = u16::from_be_bytes([payload[4], payload[5]]);
    let dscale = u16::from_be_bytes([payload[6], payload[7]]);

    if dscale > PG_NUMERIC_DSCALE_MAX {
        return Err(field_err(
            "numeric dscale exceeds PostgreSQL maximum".to_owned(),
        ));
    }

    let is_negative = match sign {
        PG_NUMERIC_POS => false,
        PG_NUMERIC_NEG => true,
        PG_NUMERIC_NAN => {
            return Err(field_err(
                "PostgreSQL numeric NaN cannot be represented in Arrow Decimal128".to_owned(),
            ));
        }
        PG_NUMERIC_PINF | PG_NUMERIC_NINF => {
            return Err(field_err(
                "PostgreSQL numeric Infinity cannot be represented in Arrow Decimal128".to_owned(),
            ));
        }
        _ => {
            return Err(field_err(format!(
                "unrecognized PostgreSQL numeric sign code (0x{sign:04x})"
            )));
        }
    };

    let expected_len = usize::from(ndigits)
        .checked_mul(2)
        .and_then(|n| n.checked_add(8))
        .ok_or_else(|| field_err("numeric payload length overflow".to_owned()))?;
    if payload.len() != expected_len {
        return Err(field_err(format!(
            "numeric payload length ({}) does not match 8 + 2 * ndigits ({expected_len})",
            payload.len()
        )));
    }

    Ok((ndigits, weight, is_negative))
}

#[cfg(any(test, feature = "test-support"))]
fn parse_four_ascii_digits(chunk: [u8; 4]) -> u16 {
    let d0 = u16::from(chunk[0].saturating_sub(b'0'));
    let d1 = u16::from(chunk[1].saturating_sub(b'0'));
    let d2 = u16::from(chunk[2].saturating_sub(b'0'));
    let d3 = u16::from(chunk[3].saturating_sub(b'0'));
    d0 * 1000 + d1 * 100 + d2 * 10 + d3
}

fn max_decimal128_magnitude(precision: u8) -> Option<u128> {
    if precision == 0 || precision > 38 {
        return None;
    }
    Some(POW10_U128[usize::from(precision)] - 1)
}

#[cfg(any(test, feature = "test-support"))]
fn write_pgcopy_header(out: &mut Vec<u8>) {
    out.extend_from_slice(PGCOPY_SIGNATURE);
    out.extend_from_slice(&0_u32.to_be_bytes()); // flags = 0 (no critical flags)
    out.extend_from_slice(&0_u32.to_be_bytes()); // header extension length = 0
}

fn validate_pgcopy_header_prefix(bytes: &[u8]) -> PgResult<usize> {
    if bytes.len() < PGCOPY_HEADER_LEN {
        return Err(PgSourceError::UnexpectedEof {
            offset: 0,
            reason: "buffer shorter than 19-byte PGCOPY header",
        });
    }

    let sig = bytes
        .get(0..PGCOPY_SIGNATURE.len())
        .ok_or(PgSourceError::UnexpectedEof {
            offset: 0,
            reason: "missing PGCOPY signature",
        })?;
    if sig != PGCOPY_SIGNATURE {
        return Err(PgSourceError::InvalidCopyHeader {
            offset: 0,
            reason: "signature does not match PGCOPY\\n\\xff\\r\\n\\0",
        });
    }

    let flags_bytes = bytes.get(11..15).ok_or(PgSourceError::UnexpectedEof {
        offset: 11,
        reason: "missing PGCOPY flags field",
    })?;
    let flags = u32::from_be_bytes([
        flags_bytes[0],
        flags_bytes[1],
        flags_bytes[2],
        flags_bytes[3],
    ]);
    if (flags & PGCOPY_CRITICAL_FLAGS_MASK) != 0 {
        return Err(PgSourceError::InvalidCopyHeader {
            offset: 11,
            reason: "unsupported critical PGCOPY header flags set",
        });
    }

    let ext_bytes = bytes.get(15..19).ok_or(PgSourceError::UnexpectedEof {
        offset: 15,
        reason: "missing PGCOPY header extension length",
    })?;
    let ext_len = u32::from_be_bytes([ext_bytes[0], ext_bytes[1], ext_bytes[2], ext_bytes[3]]);
    let ext_len_usize = usize::try_from(ext_len).map_err(|_| PgSourceError::InvalidCopyHeader {
        offset: 15,
        reason: "header extension length exceeds usize",
    })?;
    if ext_len_usize > MAX_HEADER_EXTENSION_BYTES {
        return Err(PgSourceError::LimitExceeded {
            offset: 15,
            reason: format!(
                "PGCOPY header extension length ({ext_len_usize}) exceeds cap ({MAX_HEADER_EXTENSION_BYTES})"
            ),
        });
    }

    if PGCOPY_HEADER_LEN.checked_add(ext_len_usize).is_none() {
        return Err(PgSourceError::InvalidCopyHeader {
            offset: 15,
            reason: "header extension offset overflow",
        });
    }

    Ok(ext_len_usize)
}

enum ColumnBuilder {
    Boolean(BooleanBuilder),
    Int8(Int8Builder),
    Int16(Int16Builder),
    Int32(Int32Builder),
    Int64(Int64Builder),
    UInt8(UInt8Builder),
    Float32(Float32Builder),
    Float64(Float64Builder),
    Decimal128 {
        builder: Decimal128Builder,
        precision: u8,
        scale: i8,
        max_magnitude: u128,
    },
    Utf8(StringBuilder),
    LargeUtf8(LargeStringBuilder),
    Binary(BinaryBuilder),
    LargeBinary(LargeBinaryBuilder),
    FixedSizeBinary {
        builder: FixedSizeBinaryBuilder,
        width: usize,
    },
    Date32(Date32Builder),
    Time64Nanosecond(Time64NanosecondBuilder),
    TimestampMicrosecond(TimestampMicrosecondBuilder),
    TimestampNanosecond(TimestampNanosecondBuilder),
    List {
        item_field: FieldRef,
        offsets: Vec<i32>,
        nulls: NullBufferBuilder,
        child: Box<ColumnSlot>,
    },
}

#[derive(Debug, Clone, Copy)]
struct NextBatchBudget {
    max_rows: Option<usize>,
    max_bytes: usize,
    strict_total_cap: bool,
}

struct ColumnSlot {
    name: String,
    nullable: bool,
    logical: LogicalType,
    data_bytes: usize,
    builder: ColumnBuilder,
}

impl ColumnSlot {
    #[inline]
    fn append_null(&mut self, col_idx: usize, row_index: usize, offset: usize) -> PgResult<()> {
        if !self.nullable {
            return Err(PgSourceError::MalformedField {
                row_index,
                col_index: col_idx,
                column: self.name.clone(),
                offset,
                reason: "unexpected SQL NULL for non-nullable column".to_owned(),
            });
        }
        match &mut self.builder {
            ColumnBuilder::Boolean(b) => b.append_null(),
            ColumnBuilder::Int8(b) => b.append_null(),
            ColumnBuilder::Int16(b) => b.append_null(),
            ColumnBuilder::Int32(b) => b.append_null(),
            ColumnBuilder::Int64(b) => b.append_null(),
            ColumnBuilder::UInt8(b) => b.append_null(),
            ColumnBuilder::Float32(b) => b.append_null(),
            ColumnBuilder::Float64(b) => b.append_null(),
            ColumnBuilder::Decimal128 { builder: b, .. } => b.append_null(),
            ColumnBuilder::Utf8(b) => b.append_null(),
            ColumnBuilder::LargeUtf8(b) => b.append_null(),
            ColumnBuilder::Binary(b) => b.append_null(),
            ColumnBuilder::LargeBinary(b) => b.append_null(),
            ColumnBuilder::FixedSizeBinary { builder: b, .. } => b.append_null(),
            ColumnBuilder::Date32(b) => b.append_null(),
            ColumnBuilder::Time64Nanosecond(b) => b.append_null(),
            ColumnBuilder::TimestampMicrosecond(b) => b.append_null(),
            ColumnBuilder::TimestampNanosecond(b) => b.append_null(),
            ColumnBuilder::List { offsets, nulls, .. } => {
                let last = *offsets.last().unwrap_or(&0);
                offsets.push(last);
                nulls.append_null();
            }
        }
        Ok(())
    }

    #[inline]
    #[expect(clippy::too_many_lines)]
    fn append_value(
        &mut self,
        col_idx: usize,
        payload: &[u8],
        row_index: usize,
        offset: usize,
    ) -> PgResult<()> {
        let col_name = self.name.as_str();
        let make_err = |reason: String| PgSourceError::MalformedField {
            row_index,
            col_index: col_idx,
            column: col_name.to_owned(),
            offset,
            reason,
        };

        match &mut self.builder {
            ColumnBuilder::Boolean(b) => {
                if payload.len() != 1 {
                    return Err(make_err(format!(
                        "expected 1-byte boolean payload, got {} bytes",
                        payload.len()
                    )));
                }
                match payload[0] {
                    0 => b.append_value(false),
                    1 => b.append_value(true),
                    _ => return Err(make_err("invalid boolean byte (must be 0 or 1)".to_owned())),
                }
            }
            ColumnBuilder::Int8(b) => {
                let bytes: [u8; 1] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 1-byte int8, got {}", payload.len()))
                })?;
                b.append_value(i8::from_be_bytes(bytes));
            }
            ColumnBuilder::Int16(b) => {
                let bytes: [u8; 2] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 2-byte int2, got {}", payload.len()))
                })?;
                b.append_value(i16::from_be_bytes(bytes));
            }
            ColumnBuilder::Int32(b) => {
                let bytes: [u8; 4] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 4-byte int4, got {}", payload.len()))
                })?;
                b.append_value(i32::from_be_bytes(bytes));
            }
            ColumnBuilder::Int64(b) => {
                let bytes: [u8; 8] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 8-byte int8, got {}", payload.len()))
                })?;
                b.append_value(i64::from_be_bytes(bytes));
            }
            ColumnBuilder::UInt8(b) => {
                let bytes: [u8; 1] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 1-byte uint8, got {}", payload.len()))
                })?;
                b.append_value(bytes[0]);
            }
            ColumnBuilder::Float32(b) => {
                let bytes: [u8; 4] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 4-byte float4, got {}", payload.len()))
                })?;
                b.append_value(f32::from_be_bytes(bytes));
            }
            ColumnBuilder::Float64(b) => {
                let bytes: [u8; 8] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 8-byte float8, got {}", payload.len()))
                })?;
                b.append_value(f64::from_be_bytes(bytes));
            }
            ColumnBuilder::Decimal128 {
                builder: b,
                precision,
                scale,
                max_magnitude,
            } => {
                let val = decode_pg_numeric_with_max(
                    payload,
                    *precision,
                    *scale,
                    *max_magnitude,
                    row_index,
                    col_idx,
                    col_name,
                    offset,
                )?;
                b.append_value(val);
            }
            ColumnBuilder::Utf8(b) => {
                let text = std::str::from_utf8(payload)
                    .map_err(|_| make_err("field payload is not valid UTF-8".to_owned()))?;
                b.append_value(text);
                self.data_bytes = self.data_bytes.saturating_add(payload.len());
            }
            ColumnBuilder::LargeUtf8(b) => {
                let text = std::str::from_utf8(payload)
                    .map_err(|_| make_err("field payload is not valid UTF-8".to_owned()))?;
                b.append_value(text);
                self.data_bytes = self.data_bytes.saturating_add(payload.len());
            }
            ColumnBuilder::Binary(b) => {
                b.append_value(payload);
                self.data_bytes = self.data_bytes.saturating_add(payload.len());
            }
            ColumnBuilder::LargeBinary(b) => {
                b.append_value(payload);
                self.data_bytes = self.data_bytes.saturating_add(payload.len());
            }
            ColumnBuilder::FixedSizeBinary { builder: b, width } => {
                if payload.len() != *width {
                    return Err(make_err(format!(
                        "expected {width}-byte fixed binary/UUID payload, got {}",
                        payload.len()
                    )));
                }
                b.append_value(payload)
                    .map_err(|e| PgSourceError::Core(CoreError::arrow("fixed_size_binary", &e)))?;
            }
            ColumnBuilder::Date32(b) => {
                let bytes: [u8; 4] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 4-byte date, got {}", payload.len()))
                })?;
                let pg_days = i32::from_be_bytes(bytes);
                let unix_days = pg_days.checked_add(PG_EPOCH_UNIX_DAYS).ok_or_else(|| {
                    make_err("date value overflowed Date32 epoch shift".to_owned())
                })?;
                b.append_value(unix_days);
            }
            ColumnBuilder::Time64Nanosecond(b) => {
                let bytes: [u8; 8] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 8-byte time, got {}", payload.len()))
                })?;
                let pg_micros = i64::from_be_bytes(bytes);
                if !(0..=MAX_PG_TIME_MICROS).contains(&pg_micros) {
                    return Err(make_err(
                        "PostgreSQL time microseconds outside valid 00:00:00..=24:00:00 range"
                            .to_owned(),
                    ));
                }
                let nanos = pg_micros.checked_mul(1_000).ok_or_else(|| {
                    make_err("time nanosecond conversion overflowed i64".to_owned())
                })?;
                b.append_value(nanos);
            }
            ColumnBuilder::TimestampMicrosecond(b) => {
                let bytes: [u8; 8] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 8-byte timestamp, got {}", payload.len()))
                })?;
                let pg_micros = i64::from_be_bytes(bytes);
                let unix_micros = pg_micros.checked_add(PG_EPOCH_UNIX_MICROS).ok_or_else(|| {
                    make_err("timestamp overflowed Unix epoch microsecond shift".to_owned())
                })?;
                b.append_value(unix_micros);
            }
            ColumnBuilder::TimestampNanosecond(b) => {
                let bytes: [u8; 8] = payload.try_into().map_err(|_| {
                    make_err(format!("expected 8-byte timestamp, got {}", payload.len()))
                })?;
                let pg_micros = i64::from_be_bytes(bytes);
                let unix_nanos = pg_micros
                    .checked_add(PG_EPOCH_UNIX_MICROS)
                    .and_then(|us| us.checked_mul(1_000))
                    .ok_or_else(|| {
                        make_err("timestamp overflowed Unix epoch nanosecond shift".to_owned())
                    })?;
                b.append_value(unix_nanos);
            }
            ColumnBuilder::List {
                offsets,
                nulls,
                child,
                ..
            } => {
                let header = payload.get(0..12).ok_or_else(|| {
                    make_err(format!(
                        "PostgreSQL binary array shorter than 12-byte header ({} bytes)",
                        payload.len()
                    ))
                })?;
                let ndim = i32::from_be_bytes([header[0], header[1], header[2], header[3]]);
                let hasnull = i32::from_be_bytes([header[4], header[5], header[6], header[7]]);
                if hasnull != 0 && hasnull != 1 {
                    return Err(make_err(format!(
                        "invalid PostgreSQL binary array hasnull flag: {hasnull}"
                    )));
                }
                let prev_offset = *offsets.last().unwrap_or(&0);
                if ndim == 0 {
                    if payload.len() != 12 {
                        return Err(make_err(format!(
                            "empty PostgreSQL binary array (ndim=0) has unexpected trailing bytes ({} bytes)",
                            payload.len()
                        )));
                    }
                    offsets.push(prev_offset);
                    nulls.append_non_null();
                } else if ndim == 1 {
                    let dim_hdr = payload.get(12..20).ok_or_else(|| {
                        make_err(format!(
                            "1D PostgreSQL binary array shorter than 20-byte header ({} bytes)",
                            payload.len()
                        ))
                    })?;
                    let dim = i32::from_be_bytes([dim_hdr[0], dim_hdr[1], dim_hdr[2], dim_hdr[3]]);
                    let dim_usize = usize::try_from(dim).map_err(|_| {
                        make_err(format!(
                            "negative PostgreSQL binary array dimension length: {dim}"
                        ))
                    })?;
                    let next_offset = prev_offset.checked_add(dim).ok_or_else(|| {
                        make_err(
                            "PostgreSQL binary array element count overflowed Arrow i32 offsets"
                                .to_owned(),
                        )
                    })?;
                    let mut cursor = 20usize;
                    for _ in 0..dim_usize {
                        let len_end = cursor.checked_add(4).ok_or_else(|| {
                            make_err("PostgreSQL binary array cursor overflow".to_owned())
                        })?;
                        let len_bytes = payload.get(cursor..len_end).ok_or_else(|| {
                            make_err("truncated PostgreSQL binary array element length".to_owned())
                        })?;
                        let elem_len = i32::from_be_bytes([
                            len_bytes[0],
                            len_bytes[1],
                            len_bytes[2],
                            len_bytes[3],
                        ]);
                        cursor = len_end;
                        let elem_offset = offset.saturating_add(cursor);
                        if elem_len == -1 {
                            if hasnull == 0 {
                                return Err(make_err(
                                    "PostgreSQL binary array contains NULL element (len=-1) while header hasnull=0"
                                        .to_owned(),
                                ));
                            }
                            child.append_null(col_idx, row_index, elem_offset)?;
                        } else if elem_len >= 0 {
                            let elem_len_usize = usize::try_from(elem_len).map_err(|_| {
                                make_err("invalid negative array element length".to_owned())
                            })?;
                            let elem_end = cursor.checked_add(elem_len_usize).ok_or_else(|| {
                                make_err("PostgreSQL binary array element end overflow".to_owned())
                            })?;
                            let elem_payload = payload.get(cursor..elem_end).ok_or_else(|| {
                                make_err(
                                    "truncated PostgreSQL binary array element payload".to_owned(),
                                )
                            })?;
                            child.append_value(col_idx, elem_payload, row_index, elem_offset)?;
                            cursor = elem_end;
                        } else {
                            return Err(make_err(format!(
                                "invalid negative PostgreSQL binary array element length: {elem_len}"
                            )));
                        }
                    }
                    if cursor != payload.len() {
                        return Err(make_err(format!(
                            "trailing bytes after PostgreSQL binary array elements ({} vs {})",
                            cursor,
                            payload.len()
                        )));
                    }
                    self.data_bytes = self.data_bytes.saturating_add(payload.len());
                    offsets.push(next_offset);
                    nulls.append_non_null();
                } else {
                    return Err(make_err(format!(
                        "multidimensional PostgreSQL arrays (ndim={ndim}) are not supported; only 1D arrays are supported"
                    )));
                }
            }
        }
        Ok(())
    }
}

struct ColumnBuilders {
    schema: SchemaRef,
    slots: Vec<ColumnSlot>,
    row_count: usize,
    estimated_bytes: usize,
}

impl ColumnBuilders {
    fn new(
        schema: &SchemaRef,
        config: CopyBinaryConfig,
        target_batch_bytes: usize,
    ) -> PgResult<Self> {
        let fields = schema.fields();
        let mut logical_types = Vec::with_capacity(fields.len());
        for field in fields {
            logical_types.push(LogicalType::from_arrow_field(field)?);
        }
        let batch_byte_cap = config
            .max_decoded_bytes
            .map_or(target_batch_bytes, |max_bytes| {
                target_batch_bytes.min(max_bytes)
            });
        let (row_capacity, varlen_data_capacity) =
            compute_initial_capacities(&logical_types, batch_byte_cap, config.max_rows);

        let mut slots = Vec::with_capacity(fields.len());
        for (field, logical) in fields.iter().zip(logical_types) {
            let data_capacity = if is_varlen_logical(&logical) {
                varlen_data_capacity
            } else {
                0
            };
            let builder = make_builder(&logical, field.name(), row_capacity, data_capacity)?;
            slots.push(ColumnSlot {
                name: field.name().clone(),
                nullable: field.is_nullable(),
                logical,
                data_bytes: 0,
                builder,
            });
        }
        Ok(Self {
            schema: Arc::clone(schema),
            slots,
            row_count: 0,
            estimated_bytes: 0,
        })
    }

    fn column_name(&self, idx: usize) -> &str {
        self.slots.get(idx).map_or("<unknown>", |s| s.name.as_str())
    }

    fn row_count(&self) -> usize {
        self.row_count
    }

    fn estimated_bytes(&self) -> usize {
        self.estimated_bytes
    }

    fn append_null(&mut self, col_idx: usize, row_index: usize, offset: usize) -> PgResult<()> {
        let num_cols = self.slots.len();
        let slot = self
            .slots
            .get_mut(col_idx)
            .ok_or_else(|| PgSourceError::MalformedField {
                row_index,
                col_index: col_idx,
                column: "<out_of_bounds>".to_owned(),
                offset,
                reason: "column index out of bounds".to_owned(),
            })?;
        slot.append_null(col_idx, row_index, offset)?;
        self.estimated_bytes = self.estimated_bytes.saturating_add(1);
        if col_idx + 1 == num_cols {
            self.row_count = self.row_count.saturating_add(1);
        }
        Ok(())
    }

    fn append_value(
        &mut self,
        col_idx: usize,
        payload: &[u8],
        row_index: usize,
        offset: usize,
    ) -> PgResult<()> {
        let num_cols = self.slots.len();
        let slot = self
            .slots
            .get_mut(col_idx)
            .ok_or_else(|| PgSourceError::MalformedField {
                row_index,
                col_index: col_idx,
                column: "<out_of_bounds>".to_owned(),
                offset,
                reason: "column index out of bounds".to_owned(),
            })?;
        slot.append_value(col_idx, payload, row_index, offset)?;
        self.estimated_bytes = self.estimated_bytes.saturating_add(payload.len().max(8));
        if col_idx + 1 == num_cols {
            self.row_count = self.row_count.saturating_add(1);
        }
        Ok(())
    }

    fn finish_batch(&mut self, next_budget: Option<NextBatchBudget>) -> PgResult<RecordBatch> {
        let prev_rows = self.row_count;
        let mut arrays: Vec<ArrayRef> = Vec::with_capacity(self.slots.len());
        for slot in &mut self.slots {
            arrays.push(finish_column_builder(&mut slot.builder)?);
        }

        self.row_count = 0;
        self.estimated_bytes = 0;

        let batch = RecordBatch::try_new(Arc::clone(&self.schema), arrays)
            .map_err(|e| PgSourceError::Core(CoreError::arrow("record_batch_finish", &e)))?;

        if let Some(budget) = next_budget {
            self.reallocate_builders(prev_rows, budget)?;
        } else {
            for slot in &mut self.slots {
                slot.data_bytes = 0;
            }
        }

        Ok(batch)
    }

    fn release_unused(&mut self) {
        for slot in &mut self.slots {
            match &mut slot.builder {
                ColumnBuilder::Boolean(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Int8(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Int16(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Int32(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Int64(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::UInt8(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Float32(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Float64(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Decimal128 { builder: b, .. } => {
                    let _ = b.finish();
                }
                ColumnBuilder::Utf8(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::LargeUtf8(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Binary(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::LargeBinary(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::FixedSizeBinary { builder: b, .. } => {
                    let _ = b.finish();
                }
                ColumnBuilder::Date32(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::Time64Nanosecond(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::TimestampMicrosecond(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::TimestampNanosecond(b) => {
                    let _ = b.finish();
                }
                ColumnBuilder::List {
                    offsets,
                    nulls,
                    child,
                    ..
                } => {
                    offsets.clear();
                    offsets.push(0);
                    let _ = nulls.finish();
                    let _ = finish_column_builder(&mut child.builder);
                }
            }
            slot.data_bytes = 0;
        }
        self.row_count = 0;
        self.estimated_bytes = 0;
    }

    fn reallocate_builders(&mut self, prev_rows: usize, budget: NextBatchBudget) -> PgResult<()> {
        let total_fixed_bytes = self
            .slots
            .iter()
            .map(|slot| fixed_row_bytes(&slot.logical))
            .fold(0usize, usize::saturating_add);

        let mut next_rows = prev_rows;
        if let Some(limit) = budget.max_rows {
            next_rows = next_rows.min(limit);
        }
        if let Some(max_rows) = budget.max_bytes.checked_div(total_fixed_bytes) {
            next_rows = next_rows.min(max_rows);
        }

        let fixed_total = next_rows.saturating_mul(total_fixed_bytes);
        let mut remaining_data_budget = if budget.strict_total_cap {
            budget.max_bytes.saturating_sub(fixed_total)
        } else {
            budget.max_bytes
        };

        for slot in &mut self.slots {
            let prev_data_bytes = slot.data_bytes;
            slot.data_bytes = 0;
            if next_rows == 0 {
                continue;
            }
            let data_capacity = if is_varlen_logical(&slot.logical) {
                let scaled = if prev_rows > 0 && next_rows < prev_rows {
                    scale_bytes(prev_data_bytes, next_rows, prev_rows)
                } else {
                    prev_data_bytes
                };
                let cap = scaled.min(remaining_data_budget);
                remaining_data_budget = remaining_data_budget.saturating_sub(cap);
                cap
            } else {
                0
            };
            slot.builder = make_builder(&slot.logical, &slot.name, next_rows, data_capacity)?;
        }
        Ok(())
    }
}

#[expect(clippy::too_many_lines)]
fn make_builder(
    logical: &LogicalType,
    column: &str,
    row_capacity: usize,
    data_capacity: usize,
) -> PgResult<ColumnBuilder> {
    match logical {
        LogicalType::Boolean => Ok(ColumnBuilder::Boolean(BooleanBuilder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Int8 => Ok(ColumnBuilder::Int8(Int8Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Int16 => Ok(ColumnBuilder::Int16(Int16Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Int32 => Ok(ColumnBuilder::Int32(Int32Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Int64 => Ok(ColumnBuilder::Int64(Int64Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::UInt8 => Ok(ColumnBuilder::UInt8(UInt8Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Float32 => Ok(ColumnBuilder::Float32(Float32Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Float64 => Ok(ColumnBuilder::Float64(Float64Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Decimal { precision, scale } => {
            let max_magnitude = max_decimal128_magnitude(*precision).ok_or_else(|| {
                PgSourceError::UnsupportedArrowType {
                    column: column.to_owned(),
                    arrow_type: format!("Decimal128({precision}, {scale})"),
                }
            })?;
            Ok(ColumnBuilder::Decimal128 {
                builder: Decimal128Builder::with_capacity(row_capacity),
                precision: *precision,
                scale: *scale,
                max_magnitude,
            })
        }
        LogicalType::Utf8 => Ok(ColumnBuilder::Utf8(StringBuilder::with_capacity(
            row_capacity,
            data_capacity,
        ))),
        LogicalType::LargeUtf8 => Ok(ColumnBuilder::LargeUtf8(LargeStringBuilder::with_capacity(
            row_capacity,
            data_capacity,
        ))),
        LogicalType::Binary => Ok(ColumnBuilder::Binary(BinaryBuilder::with_capacity(
            row_capacity,
            data_capacity,
        ))),
        LogicalType::LargeBinary => Ok(ColumnBuilder::LargeBinary(
            LargeBinaryBuilder::with_capacity(row_capacity, data_capacity),
        )),
        LogicalType::FixedSizeBinary(len) => {
            let width = usize::try_from(*len).map_err(|_| PgSourceError::UnsupportedArrowType {
                column: column.to_owned(),
                arrow_type: format!("FixedSizeBinary({len})"),
            })?;
            Ok(ColumnBuilder::FixedSizeBinary {
                builder: FixedSizeBinaryBuilder::with_capacity(row_capacity, *len),
                width,
            })
        }
        LogicalType::Uuid => Ok(ColumnBuilder::FixedSizeBinary {
            builder: FixedSizeBinaryBuilder::with_capacity(row_capacity, 16),
            width: 16,
        }),
        LogicalType::Date32 => Ok(ColumnBuilder::Date32(Date32Builder::with_capacity(
            row_capacity,
        ))),
        LogicalType::Time64Nanosecond => Ok(ColumnBuilder::Time64Nanosecond(
            Time64NanosecondBuilder::with_capacity(row_capacity),
        )),
        LogicalType::TimestampMicrosecond => Ok(ColumnBuilder::TimestampMicrosecond(
            TimestampMicrosecondBuilder::with_capacity(row_capacity),
        )),
        LogicalType::TimestampNanosecond => Ok(ColumnBuilder::TimestampNanosecond(
            TimestampNanosecondBuilder::with_capacity(row_capacity),
        )),
        LogicalType::List(elem) => {
            if matches!(elem.as_ref(), LogicalType::List(_)) {
                return Err(PgSourceError::UnsupportedArrowType {
                    column: column.to_owned(),
                    arrow_type: logical.to_string(),
                });
            }
            let item_field = Arc::new(elem.to_arrow_field("item", true)?);
            let child_builder = make_builder(elem.as_ref(), column, row_capacity, data_capacity)?;
            let mut offsets = Vec::with_capacity(row_capacity.saturating_add(1));
            offsets.push(0);
            Ok(ColumnBuilder::List {
                item_field,
                offsets,
                nulls: NullBufferBuilder::new(row_capacity),
                child: Box::new(ColumnSlot {
                    name: column.to_owned(),
                    nullable: true,
                    logical: elem.as_ref().clone(),
                    data_bytes: 0,
                    builder: child_builder,
                }),
            })
        }
    }
}

fn finish_column_builder(builder: &mut ColumnBuilder) -> PgResult<ArrayRef> {
    Ok(match builder {
        ColumnBuilder::Boolean(b) => Arc::new(b.finish()),
        ColumnBuilder::Int8(b) => Arc::new(b.finish()),
        ColumnBuilder::Int16(b) => Arc::new(b.finish()),
        ColumnBuilder::Int32(b) => Arc::new(b.finish()),
        ColumnBuilder::Int64(b) => Arc::new(b.finish()),
        ColumnBuilder::UInt8(b) => Arc::new(b.finish()),
        ColumnBuilder::Float32(b) => Arc::new(b.finish()),
        ColumnBuilder::Float64(b) => Arc::new(b.finish()),
        ColumnBuilder::Decimal128 {
            builder: b,
            precision,
            scale,
            ..
        } => {
            let arr = b
                .finish()
                .with_precision_and_scale(*precision, *scale)
                .map_err(|e| PgSourceError::Core(CoreError::arrow("decimal128", &e)))?;
            Arc::new(arr)
        }
        ColumnBuilder::Utf8(b) => Arc::new(b.finish()),
        ColumnBuilder::LargeUtf8(b) => Arc::new(b.finish()),
        ColumnBuilder::Binary(b) => Arc::new(b.finish()),
        ColumnBuilder::LargeBinary(b) => Arc::new(b.finish()),
        ColumnBuilder::FixedSizeBinary { builder: b, .. } => Arc::new(b.finish()),
        ColumnBuilder::Date32(b) => Arc::new(b.finish()),
        ColumnBuilder::Time64Nanosecond(b) => Arc::new(b.finish()),
        ColumnBuilder::TimestampMicrosecond(b) => Arc::new(b.finish()),
        ColumnBuilder::TimestampNanosecond(b) => Arc::new(b.finish()),
        ColumnBuilder::List {
            item_field,
            offsets,
            nulls,
            child,
        } => {
            let child_array = finish_column_builder(&mut child.builder)?;
            let raw_offsets = std::mem::replace(offsets, vec![0]);
            let offset_buf = OffsetBuffer::new(ScalarBuffer::from(raw_offsets));
            let null_buf = nulls.finish();
            let list_arr =
                ListArray::try_new(Arc::clone(item_field), offset_buf, child_array, null_buf)
                    .map_err(|e| PgSourceError::Core(CoreError::arrow("list_array", &e)))?;
            Arc::new(list_arr)
        }
    })
}

#[cfg(any(test, feature = "test-support"))]
#[expect(clippy::too_many_lines)]
fn encode_cell(
    out: &mut Vec<u8>,
    col: &dyn Array,
    logical: &LogicalType,
    row_idx: usize,
    col_idx: usize,
    column: &str,
) -> PgResult<()> {
    if col.is_null(row_idx) {
        out.extend_from_slice(&(-1_i32).to_be_bytes());
        return Ok(());
    }

    let offset = out.len();
    let type_mismatch = || PgSourceError::UnsupportedArrowType {
        column: column.to_owned(),
        arrow_type: format!("{:?}", col.data_type()),
    };

    match logical {
        LogicalType::Boolean => {
            let arr = col
                .as_any()
                .downcast_ref::<BooleanArray>()
                .ok_or_else(type_mismatch)?;
            write_field(out, &[u8::from(arr.value(row_idx))], offset)?;
        }
        LogicalType::Int8 => {
            let arr = col
                .as_any()
                .downcast_ref::<Int8Array>()
                .ok_or_else(type_mismatch)?;
            write_field(out, &arr.value(row_idx).to_be_bytes(), offset)?;
        }
        LogicalType::Int16 => {
            let arr = col
                .as_any()
                .downcast_ref::<Int16Array>()
                .ok_or_else(type_mismatch)?;
            write_field(out, &arr.value(row_idx).to_be_bytes(), offset)?;
        }
        LogicalType::Int32 => {
            let arr = col
                .as_any()
                .downcast_ref::<Int32Array>()
                .ok_or_else(type_mismatch)?;
            write_field(out, &arr.value(row_idx).to_be_bytes(), offset)?;
        }
        LogicalType::Int64 => {
            let arr = col
                .as_any()
                .downcast_ref::<Int64Array>()
                .ok_or_else(type_mismatch)?;
            write_field(out, &arr.value(row_idx).to_be_bytes(), offset)?;
        }
        LogicalType::UInt8 => {
            let arr = col
                .as_any()
                .downcast_ref::<UInt8Array>()
                .ok_or_else(type_mismatch)?;
            write_field(out, &[arr.value(row_idx)], offset)?;
        }
        LogicalType::Float32 => {
            let arr = col
                .as_any()
                .downcast_ref::<Float32Array>()
                .ok_or_else(type_mismatch)?;
            write_field(out, &arr.value(row_idx).to_be_bytes(), offset)?;
        }
        LogicalType::Float64 => {
            let arr = col
                .as_any()
                .downcast_ref::<Float64Array>()
                .ok_or_else(type_mismatch)?;
            write_field(out, &arr.value(row_idx).to_be_bytes(), offset)?;
        }
        LogicalType::Decimal { scale, .. } => {
            let arr = col
                .as_any()
                .downcast_ref::<Decimal128Array>()
                .ok_or_else(type_mismatch)?;
            let encoded = encode_pg_numeric(arr.value(row_idx), *scale)?;
            write_field(out, &encoded, offset)?;
        }
        LogicalType::Utf8 => {
            let arr = col
                .as_any()
                .downcast_ref::<StringArray>()
                .ok_or_else(type_mismatch)?;
            write_field(out, arr.value(row_idx).as_bytes(), offset)?;
        }
        LogicalType::LargeUtf8 => {
            let arr = col
                .as_any()
                .downcast_ref::<LargeStringArray>()
                .ok_or_else(type_mismatch)?;
            write_field(out, arr.value(row_idx).as_bytes(), offset)?;
        }
        LogicalType::Binary => {
            let arr = col
                .as_any()
                .downcast_ref::<BinaryArray>()
                .ok_or_else(type_mismatch)?;
            write_field(out, arr.value(row_idx), offset)?;
        }
        LogicalType::LargeBinary => {
            let arr = col
                .as_any()
                .downcast_ref::<LargeBinaryArray>()
                .ok_or_else(type_mismatch)?;
            write_field(out, arr.value(row_idx), offset)?;
        }
        LogicalType::FixedSizeBinary(_) | LogicalType::Uuid => {
            let arr = col
                .as_any()
                .downcast_ref::<FixedSizeBinaryArray>()
                .ok_or_else(type_mismatch)?;
            write_field(out, arr.value(row_idx), offset)?;
        }
        LogicalType::Date32 => {
            let arr = col
                .as_any()
                .downcast_ref::<Date32Array>()
                .ok_or_else(type_mismatch)?;
            let pg_days = arr
                .value(row_idx)
                .checked_sub(PG_EPOCH_UNIX_DAYS)
                .ok_or_else(|| PgSourceError::MalformedField {
                    row_index: row_idx,
                    col_index: col_idx,
                    column: column.to_owned(),
                    offset,
                    reason: "Date32 value underflowed PostgreSQL epoch shift".to_owned(),
                })?;
            write_field(out, &pg_days.to_be_bytes(), offset)?;
        }
        LogicalType::Time64Nanosecond => {
            let arr = col
                .as_any()
                .downcast_ref::<Time64NanosecondArray>()
                .ok_or_else(type_mismatch)?;
            let nanos = arr.value(row_idx);
            let pg_micros = nanos / 1_000;
            if !(0..=MAX_PG_TIME_MICROS).contains(&pg_micros) {
                return Err(PgSourceError::MalformedField {
                    row_index: row_idx,
                    col_index: col_idx,
                    column: column.to_owned(),
                    offset,
                    reason: "Time64Nanosecond outside valid PostgreSQL time range".to_owned(),
                });
            }
            write_field(out, &pg_micros.to_be_bytes(), offset)?;
        }
        LogicalType::TimestampMicrosecond => {
            let arr = col
                .as_any()
                .downcast_ref::<TimestampMicrosecondArray>()
                .ok_or_else(type_mismatch)?;
            let pg_micros = arr
                .value(row_idx)
                .checked_sub(PG_EPOCH_UNIX_MICROS)
                .ok_or_else(|| PgSourceError::MalformedField {
                    row_index: row_idx,
                    col_index: col_idx,
                    column: column.to_owned(),
                    offset,
                    reason: "TimestampMicrosecond underflowed PostgreSQL epoch shift".to_owned(),
                })?;
            write_field(out, &pg_micros.to_be_bytes(), offset)?;
        }
        LogicalType::TimestampNanosecond => {
            let arr = col
                .as_any()
                .downcast_ref::<TimestampNanosecondArray>()
                .ok_or_else(type_mismatch)?;
            let pg_micros = (arr.value(row_idx) / 1_000)
                .checked_sub(PG_EPOCH_UNIX_MICROS)
                .ok_or_else(|| PgSourceError::MalformedField {
                    row_index: row_idx,
                    col_index: col_idx,
                    column: column.to_owned(),
                    offset,
                    reason: "TimestampNanosecond underflowed PostgreSQL epoch shift".to_owned(),
                })?;
            write_field(out, &pg_micros.to_be_bytes(), offset)?;
        }
        LogicalType::List(elem_logical) => {
            let arr = col
                .as_any()
                .downcast_ref::<ListArray>()
                .ok_or_else(type_mismatch)?;
            let elem_values = arr.value(row_idx);
            let mut buf = Vec::new();
            if elem_values.is_empty() {
                buf.extend_from_slice(&0_i32.to_be_bytes()); // ndim = 0
                buf.extend_from_slice(&0_i32.to_be_bytes()); // hasnull = 0
                buf.extend_from_slice(&0_i32.to_be_bytes()); // element_oid = 0
            } else {
                let hasnull = i32::from(elem_values.null_count() > 0);
                let dim =
                    i32::try_from(elem_values.len()).map_err(|_| PgSourceError::LimitExceeded {
                        offset,
                        reason: "array element count exceeds i32 maximum".to_owned(),
                    })?;
                buf.extend_from_slice(&1_i32.to_be_bytes()); // ndim = 1
                buf.extend_from_slice(&hasnull.to_be_bytes());
                buf.extend_from_slice(&0_i32.to_be_bytes()); // element_oid = 0
                buf.extend_from_slice(&dim.to_be_bytes());
                buf.extend_from_slice(&1_i32.to_be_bytes()); // lbound = 1
                for i in 0..elem_values.len() {
                    encode_cell(
                        &mut buf,
                        elem_values.as_ref(),
                        elem_logical,
                        i,
                        col_idx,
                        column,
                    )?;
                }
            }
            write_field(out, &buf, offset)?;
        }
    }

    Ok(())
}

#[cfg(any(test, feature = "test-support"))]
fn write_field(out: &mut Vec<u8>, payload: &[u8], offset: usize) -> PgResult<()> {
    let len = i32::try_from(payload.len()).map_err(|_| PgSourceError::LimitExceeded {
        offset,
        reason: "field payload length exceeds PGCOPY i32 maximum".to_owned(),
    })?;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(())
}

#[cfg(test)]
mod tests {
    use arrow_schema::Schema;

    use super::*;

    fn schema_from_specs(specs: &[(&str, LogicalType, bool)]) -> SchemaRef {
        let fields = specs
            .iter()
            .map(|(name, lt, nullable)| lt.to_arrow_field(*name, *nullable).expect("arrow field"))
            .collect::<Vec<_>>();
        Arc::new(Schema::new(fields))
    }

    #[test]
    fn numeric_wire_format_round_trips_edge_cases() {
        let cases: &[(i128, u8, i8)] = &[
            (0, 10, 2),
            (1, 10, 0),
            (-1, 10, 0),
            (1_234_567, 10, 2),   // 12345.67
            (-5, 10, 4),          // -0.0005
            (5, 10, 5),           // 0.00005 (weight = -2)
            (100_000_000, 18, 4), // 10000.0000
            (-999_999_999_999, 18, 4),
            (99_999_999_999_999_999_999_999_999_999_999_999_999, 38, 10),
            (-99_999_999_999_999_999_999_999_999_999_999_999_999, 38, 10),
            (12_345_678_901_234_567_890_123_456_789_012_345_678, 38, 38),
        ];

        for &(val, precision, scale) in cases {
            let wire = encode_pg_numeric(val, scale).expect("encode numeric");
            let decoded =
                decode_pg_numeric(&wire, precision, scale, 0, 0, "amount", 0).expect("decode");
            assert_eq!(
                decoded, val,
                "round-trip mismatch for val={val}, p={precision}, s={scale}"
            );
        }
    }

    #[test]
    fn numeric_decoder_matches_hand_constructed_postgres_wire_vectors() {
        // 12345.67 => ndigits=3, weight=1, sign=0x0000, dscale=2, digits=[1, 2345, 6700]
        let mut wire = Vec::new();
        for w in [3_u16, 1, 0x0000, 2, 1, 2345, 6700] {
            wire.extend_from_slice(&w.to_be_bytes());
        }
        let v = decode_pg_numeric(&wire, 10, 2, 0, 0, "price", 0).expect("12345.67");
        assert_eq!(v, 1_234_567);

        // -0.00005 => ndigits=1, weight=-2, sign=0x4000, dscale=5, digits=[5000]
        let mut neg_tiny = Vec::new();
        neg_tiny.extend_from_slice(&1_u16.to_be_bytes());
        neg_tiny.extend_from_slice(&(-2_i16).to_be_bytes());
        neg_tiny.extend_from_slice(&0x4000_u16.to_be_bytes());
        neg_tiny.extend_from_slice(&5_u16.to_be_bytes());
        neg_tiny.extend_from_slice(&5000_u16.to_be_bytes());
        let v2 = decode_pg_numeric(&neg_tiny, 10, 5, 0, 0, "tiny", 0).expect("-0.00005");
        assert_eq!(v2, -5);

        // Reject NaN (0xC000) and +Infinity (0xD000).
        for special_sign in [PG_NUMERIC_NAN, PG_NUMERIC_PINF, PG_NUMERIC_NINF] {
            let mut special = Vec::new();
            for w in [0_u16, 0, special_sign, 0] {
                special.extend_from_slice(&w.to_be_bytes());
            }
            assert!(matches!(
                decode_pg_numeric(&special, 10, 2, 0, 0, "special", 0),
                Err(PgSourceError::MalformedField { .. })
            ));
        }

        // Reject digit >= 10000.
        let mut bad_digit = Vec::new();
        for w in [1_u16, 0, 0, 0, 10_000] {
            bad_digit.extend_from_slice(&w.to_be_bytes());
        }
        assert!(matches!(
            decode_pg_numeric(&bad_digit, 10, 0, 0, 0, "bad", 0),
            Err(PgSourceError::MalformedField { .. })
        ));

        // Reject fractional precision loss (12.345 into scale 2).
        let mut lossy = Vec::new();
        for w in [2_u16, 0, 0, 3, 12, 3450] {
            lossy.extend_from_slice(&w.to_be_bytes());
        }
        assert!(matches!(
            decode_pg_numeric(&lossy, 10, 2, 0, 0, "lossy", 0),
            Err(PgSourceError::MalformedField { .. })
        ));
    }

    fn pg_numeric_wire(weight: i16, sign: u16, dscale: u16, digits: &[u16]) -> Vec<u8> {
        let mut wire = Vec::with_capacity(8 + digits.len() * 2);
        let ndigits = u16::try_from(digits.len()).expect("ndigits");
        wire.extend_from_slice(&ndigits.to_be_bytes());
        wire.extend_from_slice(&weight.to_be_bytes());
        wire.extend_from_slice(&sign.to_be_bytes());
        wire.extend_from_slice(&dscale.to_be_bytes());
        for &d in digits {
            wire.extend_from_slice(&d.to_be_bytes());
        }
        wire
    }

    #[test]
    fn numeric_horner_scaling_leading_zeros_negative_scales_and_bounds() {
        // Leading zero digits at high weight (exp10 = 80..40 > 38) must not overflow.
        let lead_zeros =
            pg_numeric_wire(20, PG_NUMERIC_POS, 0, &[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
        assert_eq!(
            decode_pg_numeric(&lead_zeros, 38, 0, 0, 0, "lead", 0).expect("leading zeros"),
            1_000_000_000_000_000_000_000_000_000_000_000_000_i128
        );
        let all_zeros_high = pg_numeric_wire(20, PG_NUMERIC_NEG, 0, &[0, 0, 0]);
        assert_eq!(
            decode_pg_numeric(&all_zeros_high, 10, 0, 0, 0, "zero", 0).expect("all zeros"),
            0
        );

        // Multi-group Horner scaling: trailing zero group, middle zero + fractional, trailing zero frac.
        let trail_zero = pg_numeric_wire(2, PG_NUMERIC_POS, 0, &[12, 0]);
        assert_eq!(
            decode_pg_numeric(&trail_zero, 18, 0, 0, 0, "tz", 0).expect("trailing zero group"),
            1_200_000_000
        );
        let mid_zero_frac = pg_numeric_wire(2, PG_NUMERIC_POS, 2, &[1, 0, 2345, 6700]);
        assert_eq!(
            decode_pg_numeric(&mid_zero_frac, 18, 2, 0, 0, "mzf", 0).expect("mid zero + frac"),
            10_000_234_567
        );
        let trail_zero_frac = pg_numeric_wire(1, PG_NUMERIC_POS, 2, &[1, 2345, 0]);
        assert_eq!(
            decode_pg_numeric(&trail_zero_frac, 10, 2, 0, 0, "tzf", 0).expect("trailing zero frac"),
            1_234_500
        );

        // Negative target scale: 123400 at scale -2 => 1234; 123450 => fractional loss error.
        let neg_scale_pos = pg_numeric_wire(1, PG_NUMERIC_POS, 0, &[12, 3400]);
        assert_eq!(
            decode_pg_numeric(&neg_scale_pos, 10, -2, 0, 0, "ns", 0).expect("neg scale pos"),
            1234
        );
        let neg_scale_neg = pg_numeric_wire(1, PG_NUMERIC_NEG, 0, &[12, 3400]);
        assert_eq!(
            decode_pg_numeric(&neg_scale_neg, 10, -2, 0, 0, "ns", 0).expect("neg scale neg"),
            -1234
        );
        let neg_scale_lossy = pg_numeric_wire(1, PG_NUMERIC_POS, 0, &[12, 3450]);
        assert!(matches!(
            decode_pg_numeric(&neg_scale_lossy, 10, -2, 0, 0, "ns", 0),
            Err(PgSourceError::MalformedField { .. })
        ));

        // Boundary Decimal128(38, s) magnitudes and 10^38 rejection.
        let max_38 = 99_999_999_999_999_999_999_999_999_999_999_999_999_i128;
        for scale in [0_i8, 10, 38] {
            for val in [max_38, -max_38] {
                let wire = encode_pg_numeric(val, scale).expect("encode max 38");
                let decoded =
                    decode_pg_numeric(&wire, 38, scale, 0, 0, "max38", 0).expect("decode max 38");
                assert_eq!(decoded, val);
            }
        }
        let exact_10_pow_38 = pg_numeric_wire(9, PG_NUMERIC_POS, 0, &[100]);
        assert!(matches!(
            decode_pg_numeric(&exact_10_pow_38, 38, 0, 0, 0, "over38", 0),
            Err(PgSourceError::MalformedField { .. })
        ));
        let multi_digit_u128_overflow = pg_numeric_wire(9, PG_NUMERIC_POS, 2, &[9999, 1]);
        assert!(matches!(
            decode_pg_numeric(&multi_digit_u128_overflow, 38, 2, 0, 0, "over128", 0),
            Err(PgSourceError::MalformedField { .. })
        ));
    }

    #[test]
    fn pgcopy_round_trip_covers_all_postgres_types_and_nulls() {
        let schema = schema_from_specs(&[
            ("c_bool", LogicalType::Boolean, true),
            ("c_i16", LogicalType::Int16, true),
            ("c_i32", LogicalType::Int32, false),
            ("c_i64", LogicalType::Int64, true),
            ("c_f32", LogicalType::Float32, true),
            ("c_f64", LogicalType::Float64, true),
            ("c_dec", LogicalType::decimal(18, 4).expect("dec"), true),
            ("c_text", LogicalType::Utf8, true),
            ("c_bin", LogicalType::Binary, true),
            ("c_uuid", LogicalType::Uuid, true),
            ("c_date", LogicalType::Date32, true),
            ("c_time", LogicalType::Time64Nanosecond, true),
            ("c_ts", LogicalType::TimestampMicrosecond, true),
        ]);

        let uuid1: [u8; 16] = [
            0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0x4C, 0xDE, 0x8F, 0x01, 0x23, 0x45, 0x67, 0x89,
            0xAB, 0xCD,
        ];
        let mut uuid_builder = FixedSizeBinaryBuilder::new(16);
        uuid_builder.append_value(uuid1).expect("uuid1");
        uuid_builder.append_null();

        let dec_arr = Decimal128Array::from(vec![Some(123_456_789_i128), None])
            .with_precision_and_scale(18, 4)
            .expect("dec");

        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(BooleanArray::from(vec![Some(true), None])),
                Arc::new(Int16Array::from(vec![Some(-32_000), None])),
                Arc::new(Int32Array::from(vec![1, 2])),
                Arc::new(Int64Array::from(vec![Some(9_000_000_000_000), None])),
                Arc::new(Float32Array::from(vec![Some(3.25_f32), None])),
                Arc::new(Float64Array::from(vec![Some(-42.125_f64), None])),
                Arc::new(dec_arr),
                Arc::new(StringArray::from(vec![Some("hello-pgcopy"), None])),
                Arc::new(BinaryArray::from_opt_vec(vec![
                    Some(b"\x00\xDE\xAD\xBE\xEF"),
                    None,
                ])),
                Arc::new(uuid_builder.finish()),
                // 2000-01-01 (10_957) and NULL; pre-2000 date tested below.
                Arc::new(Date32Array::from(vec![Some(PG_EPOCH_UNIX_DAYS), None])),
                Arc::new(Time64NanosecondArray::from(vec![
                    Some(45_296_123_456_000), // 12:34:56.123456
                    None,
                ])),
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(PG_EPOCH_UNIX_MICROS + 1_500_000),
                    None,
                ])),
            ],
        )
        .expect("input batch");

        let encoded = encode_copy_binary_batch(&batch).expect("encode pgcopy");
        assert!(encoded.starts_with(PGCOPY_SIGNATURE));
        assert!(encoded.ends_with(&(-1_i16).to_be_bytes()));

        let decoded = decode_copy_binary(
            &encoded,
            &schema,
            CopyBinaryConfig::default(),
            &CancellationToken::new(),
        )
        .expect("decode pgcopy");
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0], batch);
    }

    #[test]
    fn hostile_and_corrupt_pgcopy_inputs_fail_safely_without_panics() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int32, false),
            ("label", LogicalType::Utf8, true),
        ]);
        let cancel = CancellationToken::new();

        // 1. Bad signature.
        let mut bad_sig = vec![0u8; 25];
        bad_sig[..6].copy_from_slice(b"NOTPG!");
        assert!(matches!(
            decode_copy_binary(&bad_sig, &schema, CopyBinaryConfig::default(), &cancel),
            Err(PgSourceError::InvalidCopyHeader { .. })
        ));

        // 2. Critical flag bit set (bit 16 = 0x0001_0000).
        let mut crit_flags = Vec::new();
        crit_flags.extend_from_slice(PGCOPY_SIGNATURE);
        crit_flags.extend_from_slice(&0x0001_0000_u32.to_be_bytes());
        crit_flags.extend_from_slice(&0_u32.to_be_bytes());
        crit_flags.extend_from_slice(&(-1_i16).to_be_bytes());
        assert!(matches!(
            decode_copy_binary(&crit_flags, &schema, CopyBinaryConfig::default(), &cancel),
            Err(PgSourceError::InvalidCopyHeader { .. })
        ));

        // 3. Field length bomb cap exceeded.
        let mut bomb = Vec::new();
        write_pgcopy_header(&mut bomb);
        bomb.extend_from_slice(&2_i16.to_be_bytes());
        bomb.extend_from_slice(&4_i32.to_be_bytes());
        bomb.extend_from_slice(&1_i32.to_be_bytes());
        bomb.extend_from_slice(&(1024_i32).to_be_bytes());
        bomb.extend_from_slice(&vec![b'a'; 1024]);
        bomb.extend_from_slice(&(-1_i16).to_be_bytes());
        let cfg = CopyBinaryConfig {
            max_field_bytes: 64,
            ..CopyBinaryConfig::default()
        };
        assert!(matches!(
            decode_copy_binary(&bomb, &schema, cfg, &cancel),
            Err(PgSourceError::LimitExceeded { .. })
        ));

        // 4. NULL in non-nullable column.
        let mut null_in_non_null = Vec::new();
        write_pgcopy_header(&mut null_in_non_null);
        null_in_non_null.extend_from_slice(&2_i16.to_be_bytes());
        null_in_non_null.extend_from_slice(&(-1_i32).to_be_bytes());
        null_in_non_null.extend_from_slice(&(-1_i32).to_be_bytes());
        null_in_non_null.extend_from_slice(&(-1_i16).to_be_bytes());
        assert!(matches!(
            decode_copy_binary(
                &null_in_non_null,
                &schema,
                CopyBinaryConfig::default(),
                &cancel
            ),
            Err(PgSourceError::MalformedField { .. })
        ));

        // 5. Invalid UTF-8 does not leak raw bytes in error message.
        let mut bad_utf8 = Vec::new();
        write_pgcopy_header(&mut bad_utf8);
        bad_utf8.extend_from_slice(&2_i16.to_be_bytes());
        bad_utf8.extend_from_slice(&4_i32.to_be_bytes());
        bad_utf8.extend_from_slice(&1_i32.to_be_bytes());
        let secret_bad = b"CANARY_SECRET_\xFF\xFE";
        bad_utf8.extend_from_slice(&i32::try_from(secret_bad.len()).unwrap().to_be_bytes());
        bad_utf8.extend_from_slice(secret_bad);
        bad_utf8.extend_from_slice(&(-1_i16).to_be_bytes());
        let err = decode_copy_binary(&bad_utf8, &schema, CopyBinaryConfig::default(), &cancel)
            .expect_err("invalid utf8 must fail");
        let rendered = format!("{err} | {err:?}");
        assert!(!rendered.contains("CANARY_SECRET"));

        // 6. Trailing bytes after EOF trailer rejected.
        let mut trailing = Vec::new();
        write_pgcopy_header(&mut trailing);
        trailing.extend_from_slice(&(-1_i16).to_be_bytes());
        trailing.push(0x42);
        assert!(matches!(
            decode_copy_binary(&trailing, &schema, CopyBinaryConfig::default(), &cancel),
            Err(PgSourceError::MalformedTuple { .. })
        ));
    }

    #[test]
    fn empty_schema_is_rejected_before_looping_on_zero_field_tuples() {
        let empty_schema = Arc::new(Schema::empty());
        let mut wire = Vec::new();
        write_pgcopy_header(&mut wire);
        // 1000 zero-column tuples followed by EOF trailer.
        for _ in 0..1000 {
            wire.extend_from_slice(&0_i16.to_be_bytes());
        }
        wire.extend_from_slice(&(-1_i16).to_be_bytes());

        let err = decode_copy_binary(
            &wire,
            &empty_schema,
            CopyBinaryConfig::default(),
            &CancellationToken::new(),
        )
        .expect_err("0-column schema must be rejected");
        assert!(matches!(
            err,
            PgSourceError::Core(CoreError::InvalidInput { .. })
        ));
    }

    #[test]
    fn cumulative_max_decoded_bytes_cap_rejects_oversized_stream() {
        let schema = schema_from_specs(&[("txt", LogicalType::Utf8, false)]);
        let rows: Vec<String> = (0..100)
            .map(|i| format!("payload-{i:04}-xxxxxxxx"))
            .collect();
        let batch =
            RecordBatch::try_new(Arc::clone(&schema), vec![Arc::new(StringArray::from(rows))])
                .expect("batch");
        let wire = encode_copy_binary_batch(&batch).expect("encode");

        let err = decode_copy_binary(
            &wire,
            &schema,
            CopyBinaryConfig {
                target_batch_bytes: 256,
                max_decoded_bytes: Some(512),
                ..CopyBinaryConfig::default()
            },
            &CancellationToken::new(),
        )
        .expect_err("exceeding max_decoded_bytes must fail with BudgetExceeded");
        assert!(matches!(
            err,
            PgSourceError::Core(CoreError::BudgetExceeded { .. })
        ));
    }

    #[test]
    fn pgcopy_round_trip_covers_all_19_logical_types_and_nulls_with_multi_batch_flush() {
        let schema = schema_from_specs(&[
            ("c_bool", LogicalType::Boolean, true),
            ("c_i8", LogicalType::Int8, true),
            ("c_i16", LogicalType::Int16, true),
            ("c_i32", LogicalType::Int32, true),
            ("c_i64", LogicalType::Int64, true),
            ("c_u8", LogicalType::UInt8, true),
            ("c_f32", LogicalType::Float32, true),
            ("c_f64", LogicalType::Float64, true),
            ("c_dec", LogicalType::decimal(18, 4).expect("dec"), true),
            ("c_utf8", LogicalType::Utf8, true),
            ("c_lutf8", LogicalType::LargeUtf8, true),
            ("c_bin", LogicalType::Binary, true),
            ("c_lbin", LogicalType::LargeBinary, true),
            (
                "c_fsb",
                LogicalType::fixed_size_binary(4).expect("fsb"),
                true,
            ),
            ("c_uuid", LogicalType::Uuid, true),
            ("c_date", LogicalType::Date32, true),
            ("c_time", LogicalType::Time64Nanosecond, true),
            ("c_ts_us", LogicalType::TimestampMicrosecond, true),
            ("c_ts_ns", LogicalType::TimestampNanosecond, true),
        ]);

        let mut fsb_b = FixedSizeBinaryBuilder::new(4);
        fsb_b.append_value(b"ABCD").expect("fsb");
        fsb_b.append_null();

        let mut uuid_b = FixedSizeBinaryBuilder::new(16);
        uuid_b.append_value([0x11_u8; 16]).expect("uuid");
        uuid_b.append_null();

        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(BooleanArray::from(vec![Some(false), None])),
                Arc::new(Int8Array::from(vec![Some(-12), None])),
                Arc::new(Int16Array::from(vec![Some(1024), None])),
                Arc::new(Int32Array::from(vec![Some(-42), None])),
                Arc::new(Int64Array::from(vec![Some(999_999_999), None])),
                Arc::new(UInt8Array::from(vec![Some(200), None])),
                Arc::new(Float32Array::from(vec![Some(1.25), None])),
                Arc::new(Float64Array::from(vec![Some(-2.5), None])),
                Arc::new(
                    Decimal128Array::from(vec![Some(50_000_i128), None])
                        .with_precision_and_scale(18, 4)
                        .expect("dec"),
                ),
                Arc::new(StringArray::from(vec![Some("hi"), None])),
                Arc::new(LargeStringArray::from(vec![Some("large-hi"), None])),
                Arc::new(BinaryArray::from_opt_vec(vec![Some(b"\x01\x02"), None])),
                Arc::new(LargeBinaryArray::from_opt_vec(vec![
                    Some(b"\x03\x04\x05"),
                    None,
                ])),
                Arc::new(fsb_b.finish()),
                Arc::new(uuid_b.finish()),
                Arc::new(Date32Array::from(vec![Some(PG_EPOCH_UNIX_DAYS), None])),
                Arc::new(Time64NanosecondArray::from(vec![Some(1_000_000_000), None])),
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(PG_EPOCH_UNIX_MICROS),
                    None,
                ])),
                Arc::new(TimestampNanosecondArray::from(vec![
                    Some(PG_EPOCH_UNIX_MICROS * 1_000),
                    None,
                ])),
            ],
        )
        .expect("all 19 batch");

        let wire = encode_copy_binary_batch(&batch).expect("encode all 19");
        // Tiny target_batch_bytes forces multi-batch flush inside decode_copy_binary loop.
        let batches = decode_copy_binary(
            &wire,
            &schema,
            CopyBinaryConfig {
                target_batch_bytes: 1,
                ..CopyBinaryConfig::default()
            },
            &CancellationToken::new(),
        )
        .expect("decode all 19");
        assert_eq!(batches.len(), 2);
        let combined = arrow_select::concat::concat_batches(&schema, &batches).expect("concat");
        assert_eq!(combined, batch);

        // Encoding zero batches still emits valid empty PGCOPY stream.
        let empty_wire = encode_copy_binary(&[]).expect("encode empty");
        let empty_decoded = decode_copy_binary(
            &empty_wire,
            &schema,
            CopyBinaryConfig::default(),
            &CancellationToken::new(),
        )
        .expect("decode empty");
        assert_eq!(empty_decoded, []);
    }

    #[test]
    fn numeric_header_and_overflow_edge_cases_are_rejected_safely() {
        // encode_pg_numeric rejects out-of-range scale.
        assert!(encode_pg_numeric(10, -1).is_err());
        assert!(encode_pg_numeric(10, 39).is_err());

        // Short header (< 8 bytes).
        assert!(decode_pg_numeric(&[0u8; 4], 10, 2, 0, 0, "n", 0).is_err());

        // Negative ndigits (-1_i16).
        let mut neg_nd = Vec::new();
        neg_nd.extend_from_slice(&(-1_i16).to_be_bytes());
        neg_nd.extend_from_slice(&[0u8; 6]);
        assert!(decode_pg_numeric(&neg_nd, 10, 2, 0, 0, "n", 0).is_err());

        // ndigits > MAX_NUMERIC_DIGITS -> LimitExceeded.
        let mut huge_nd = Vec::new();
        for w in [MAX_NUMERIC_DIGITS + 1, 0, 0, 0] {
            huge_nd.extend_from_slice(&w.to_be_bytes());
        }
        assert!(matches!(
            decode_pg_numeric(&huge_nd, 10, 2, 0, 0, "n", 0),
            Err(PgSourceError::LimitExceeded { .. })
        ));

        // dscale > PG_NUMERIC_DSCALE_MAX.
        let mut bad_dscale = Vec::new();
        for w in [0_u16, 0, 0, PG_NUMERIC_DSCALE_MAX + 1] {
            bad_dscale.extend_from_slice(&w.to_be_bytes());
        }
        assert!(decode_pg_numeric(&bad_dscale, 10, 2, 0, 0, "n", 0).is_err());

        // Unrecognized sign code.
        let mut bad_sign = Vec::new();
        for w in [0_u16, 0, 0x1234, 0] {
            bad_sign.extend_from_slice(&w.to_be_bytes());
        }
        assert!(decode_pg_numeric(&bad_sign, 10, 2, 0, 0, "n", 0).is_err());

        // Payload length mismatch vs 8 + 2 * ndigits.
        let mut bad_len = Vec::new();
        for w in [2_u16, 0, 0, 0, 1] {
            bad_len.extend_from_slice(&w.to_be_bytes());
        }
        assert!(decode_pg_numeric(&bad_len, 10, 0, 0, 0, "n", 0).is_err());

        // Middle zero digit skipped cleanly: [1, 0, 2] with weight=2 => 100000002.
        let mut with_zero = Vec::new();
        for w in [3_u16, 2, 0, 0, 1, 0, 2] {
            with_zero.extend_from_slice(&w.to_be_bytes());
        }
        assert_eq!(
            decode_pg_numeric(&with_zero, 18, 0, 0, 0, "n", 0).expect("mid zero"),
            100_000_002
        );

        // exp10 > 38 overflow (weight=20, digit=1).
        let mut exp_overflow = Vec::new();
        for w in [1_u16, 20, 0, 0, 1] {
            exp_overflow.extend_from_slice(&w.to_be_bytes());
        }
        assert!(decode_pg_numeric(&exp_overflow, 38, 0, 0, 0, "n", 0).is_err());

        // u128 scaling overflow (exp10 = 38, digit = 9999 => 9999 * 10^38 overflows u128).
        let mut scale_overflow = Vec::new();
        for w in [1_u16, 9, 0, 2, 9999] {
            scale_overflow.extend_from_slice(&w.to_be_bytes());
        }
        assert!(decode_pg_numeric(&scale_overflow, 38, 2, 0, 0, "n", 0).is_err());

        // exp10 <= -4 fractional precision loss (weight=-2, scale=2 => exp10 = -6).
        let mut deep_frac = Vec::new();
        deep_frac.extend_from_slice(&1_u16.to_be_bytes());
        deep_frac.extend_from_slice(&(-2_i16).to_be_bytes());
        deep_frac.extend_from_slice(&0_u16.to_be_bytes());
        deep_frac.extend_from_slice(&6_u16.to_be_bytes());
        deep_frac.extend_from_slice(&1_u16.to_be_bytes());
        assert!(decode_pg_numeric(&deep_frac, 10, 2, 0, 0, "n", 0).is_err());

        // Invalid precision (0 and 39) & magnitude exceeding Decimal128(3, 0).
        let mut thousand = Vec::new();
        for w in [1_u16, 0, 0, 0, 1000] {
            thousand.extend_from_slice(&w.to_be_bytes());
        }
        assert!(decode_pg_numeric(&thousand, 0, 0, 0, 0, "n", 0).is_err());
        assert!(decode_pg_numeric(&thousand, 39, 0, 0, 0, "n", 0).is_err());
        assert!(decode_pg_numeric(&thousand, 3, 0, 0, 0, "n", 0).is_err());
    }

    #[test]
    fn decimal128_builder_rejects_invalid_precision_at_setup() {
        assert_eq!(max_decimal128_magnitude(0), None);
        assert_eq!(max_decimal128_magnitude(1), Some(9));
        assert_eq!(
            max_decimal128_magnitude(38),
            Some(99_999_999_999_999_999_999_999_999_999_999_999_999)
        );
        assert_eq!(max_decimal128_magnitude(39), None);

        assert!(matches!(
            make_builder(
                &LogicalType::Decimal {
                    precision: 0,
                    scale: 0
                },
                "bad0",
                8,
                0
            ),
            Err(PgSourceError::UnsupportedArrowType { .. })
        ));
        assert!(matches!(
            make_builder(
                &LogicalType::Decimal {
                    precision: 39,
                    scale: 2
                },
                "bad39",
                8,
                0
            ),
            Err(PgSourceError::UnsupportedArrowType { .. })
        ));
        assert!(
            make_builder(
                &LogicalType::Decimal {
                    precision: 1,
                    scale: 0
                },
                "ok1",
                8,
                0
            )
            .is_ok()
        );
        assert!(
            make_builder(
                &LogicalType::Decimal {
                    precision: 38,
                    scale: 10
                },
                "ok38",
                8,
                0
            )
            .is_ok()
        );
    }

    #[test]
    fn header_tuple_field_framing_per_type_payload_and_encoder_errors() {
        // 1. Pre-cancelled decode_copy_binary.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let simple_schema = schema_from_specs(&[("id", LogicalType::Int32, false)]);
        let mut empty_stream = Vec::new();
        write_pgcopy_header(&mut empty_stream);
        empty_stream.extend_from_slice(&(-1_i16).to_be_bytes());
        assert!(matches!(
            decode_copy_binary(
                &empty_stream,
                &simple_schema,
                CopyBinaryConfig::default(),
                &cancelled
            ),
            Err(PgSourceError::Core(CoreError::Cancelled))
        ));

        // 2. Header errors: short buffer, ext_len > cap, truncated ext, valid non-empty ext.
        let uncanceled = CancellationToken::new();
        assert!(matches!(
            decode_copy_binary(
                b"PGCOPY",
                &simple_schema,
                CopyBinaryConfig::default(),
                &uncanceled
            ),
            Err(PgSourceError::UnexpectedEof { .. })
        ));
        let mut huge_ext = Vec::new();
        huge_ext.extend_from_slice(PGCOPY_SIGNATURE);
        huge_ext.extend_from_slice(&0_u32.to_be_bytes());
        huge_ext.extend_from_slice(
            &(u32::try_from(MAX_HEADER_EXTENSION_BYTES).unwrap() + 1).to_be_bytes(),
        );
        assert!(matches!(
            decode_copy_binary(
                &huge_ext,
                &simple_schema,
                CopyBinaryConfig::default(),
                &uncanceled
            ),
            Err(PgSourceError::LimitExceeded { .. })
        ));
        let mut trunc_ext = Vec::new();
        trunc_ext.extend_from_slice(PGCOPY_SIGNATURE);
        trunc_ext.extend_from_slice(&0_u32.to_be_bytes());
        trunc_ext.extend_from_slice(&16_u32.to_be_bytes());
        trunc_ext.extend_from_slice(&[0u8; 4]);
        assert!(matches!(
            decode_copy_binary(
                &trunc_ext,
                &simple_schema,
                CopyBinaryConfig::default(),
                &uncanceled
            ),
            Err(PgSourceError::UnexpectedEof { .. })
        ));
        let mut ok_ext = Vec::new();
        ok_ext.extend_from_slice(PGCOPY_SIGNATURE);
        ok_ext.extend_from_slice(&0_u32.to_be_bytes());
        ok_ext.extend_from_slice(&4_u32.to_be_bytes());
        ok_ext.extend_from_slice(b"EXT!");
        ok_ext.extend_from_slice(&(-1_i16).to_be_bytes());
        assert_eq!(
            decode_copy_binary(
                &ok_ext,
                &simple_schema,
                CopyBinaryConfig::default(),
                &uncanceled
            )
            .expect("valid ext"),
            Vec::<RecordBatch>::new()
        );
    }

    #[test]
    fn tuple_and_field_framing_errors_are_rejected() {
        let cancel = CancellationToken::new();
        let simple_schema = schema_from_specs(&[("id", LogicalType::Int32, false)]);

        // Tuple & field framing errors: negative field count < -1, mismatched col count,
        // negative field length < -1, truncated payload.
        let mut neg_cols = Vec::new();
        write_pgcopy_header(&mut neg_cols);
        neg_cols.extend_from_slice(&(-2_i16).to_be_bytes());
        assert!(matches!(
            decode_copy_binary(
                &neg_cols,
                &simple_schema,
                CopyBinaryConfig::default(),
                &cancel
            ),
            Err(PgSourceError::MalformedTuple { .. })
        ));

        let mut wrong_cols = Vec::new();
        write_pgcopy_header(&mut wrong_cols);
        wrong_cols.extend_from_slice(&2_i16.to_be_bytes());
        assert!(matches!(
            decode_copy_binary(
                &wrong_cols,
                &simple_schema,
                CopyBinaryConfig::default(),
                &cancel
            ),
            Err(PgSourceError::MalformedTuple { .. })
        ));

        let mut neg_flen = Vec::new();
        write_pgcopy_header(&mut neg_flen);
        neg_flen.extend_from_slice(&1_i16.to_be_bytes());
        neg_flen.extend_from_slice(&(-2_i32).to_be_bytes());
        assert!(matches!(
            decode_copy_binary(
                &neg_flen,
                &simple_schema,
                CopyBinaryConfig::default(),
                &cancel
            ),
            Err(PgSourceError::MalformedField { .. })
        ));

        let mut trunc_payload = Vec::new();
        write_pgcopy_header(&mut trunc_payload);
        trunc_payload.extend_from_slice(&1_i16.to_be_bytes());
        trunc_payload.extend_from_slice(&4_i32.to_be_bytes());
        trunc_payload.extend_from_slice(&[1, 2]);
        assert!(matches!(
            decode_copy_binary(
                &trunc_payload,
                &simple_schema,
                CopyBinaryConfig::default(),
                &cancel
            ),
            Err(PgSourceError::UnexpectedEof { .. })
        ));
    }

    #[test]
    fn per_type_malformed_payloads_and_encoder_errors_are_rejected() {
        let cancel = CancellationToken::new();
        let simple_schema = schema_from_specs(&[("id", LogicalType::Int32, false)]);

        // Per-type malformed payload checks across every fixed/temporal/utf8 builder.
        let make_single_field_wire = |payload: &[u8]| -> Vec<u8> {
            let mut w = Vec::new();
            write_pgcopy_header(&mut w);
            w.extend_from_slice(&1_i16.to_be_bytes());
            w.extend_from_slice(&i32::try_from(payload.len()).unwrap().to_be_bytes());
            w.extend_from_slice(payload);
            w.extend_from_slice(&(-1_i16).to_be_bytes());
            w
        };

        let bad_payload_cases: Vec<(LogicalType, Vec<u8>)> = vec![
            (LogicalType::Boolean, vec![]),
            (LogicalType::Boolean, vec![2]),
            (LogicalType::Int8, vec![1, 2]),
            (LogicalType::Int16, vec![1]),
            (LogicalType::Int32, vec![1, 2]),
            (LogicalType::Int64, vec![1, 2, 3]),
            (LogicalType::UInt8, vec![1, 2]),
            (LogicalType::Float32, vec![1]),
            (LogicalType::Float64, vec![1]),
            (LogicalType::LargeUtf8, vec![0xFF, 0xFE]),
            (LogicalType::fixed_size_binary(4).expect("fsb"), vec![1, 2]),
            (LogicalType::Uuid, vec![1, 2, 3]),
            (LogicalType::Date32, vec![1]),
            (LogicalType::Date32, i32::MAX.to_be_bytes().to_vec()),
            (LogicalType::Time64Nanosecond, vec![1]),
            (
                LogicalType::Time64Nanosecond,
                (-1_i64).to_be_bytes().to_vec(),
            ),
            (
                LogicalType::Time64Nanosecond,
                (MAX_PG_TIME_MICROS + 1).to_be_bytes().to_vec(),
            ),
            (LogicalType::TimestampMicrosecond, vec![1]),
            (
                LogicalType::TimestampMicrosecond,
                i64::MAX.to_be_bytes().to_vec(),
            ),
            (LogicalType::TimestampNanosecond, vec![1]),
            (
                LogicalType::TimestampNanosecond,
                i64::MAX.to_be_bytes().to_vec(),
            ),
        ];

        for (lt, bad_payload) in bad_payload_cases {
            let s = schema_from_specs(&[("c", lt.clone(), true)]);
            let wire = make_single_field_wire(&bad_payload);
            assert!(
                matches!(
                    decode_copy_binary(&wire, &s, CopyBinaryConfig::default(), &cancel),
                    Err(PgSourceError::MalformedField { .. })
                ),
                "expected MalformedField for {lt:?}"
            );
        }

        // Internal builder out-of-bounds col_idx & negative FixedSizeBinary width.
        let mut builders = ColumnBuilders::new(
            &simple_schema,
            CopyBinaryConfig::default(),
            DEFAULT_TARGET_BATCH_BYTES,
        )
        .expect("builders");
        assert!(builders.append_null(99, 0, 0).is_err());
        assert!(builders.append_value(99, b"1234", 0, 0).is_err());
        assert!(make_builder(&LogicalType::FixedSizeBinary(-1), "bad_fsb", 0, 0).is_err());
    }

    #[test]
    fn encoder_rejects_mismatched_schemas_out_of_range_temporals_and_type_mismatches() {
        let simple_schema = schema_from_specs(&[("id", LogicalType::Int32, false)]);
        let b1 = RecordBatch::try_new(
            Arc::clone(&simple_schema),
            vec![Arc::new(Int32Array::from(vec![1]))],
        )
        .expect("b1");
        let two_col_schema = schema_from_specs(&[
            ("a", LogicalType::Int32, false),
            ("b", LogicalType::Int32, false),
        ]);
        let b2 = RecordBatch::try_new(
            two_col_schema,
            vec![
                Arc::new(Int32Array::from(vec![1])),
                Arc::new(Int32Array::from(vec![2])),
            ],
        )
        .expect("b2");
        assert!(matches!(
            encode_copy_binary(&[b1, b2]),
            Err(PgSourceError::MalformedTuple { .. })
        ));

        let bad_date = RecordBatch::try_new(
            schema_from_specs(&[("d", LogicalType::Date32, false)]),
            vec![Arc::new(Date32Array::from(vec![i32::MIN]))],
        )
        .expect("bad date");
        assert!(encode_copy_binary_batch(&bad_date).is_err());

        let bad_time = RecordBatch::try_new(
            schema_from_specs(&[("t", LogicalType::Time64Nanosecond, false)]),
            vec![Arc::new(Time64NanosecondArray::from(vec![-1_000]))],
        )
        .expect("bad time");
        assert!(encode_copy_binary_batch(&bad_time).is_err());

        let bad_ts_us = RecordBatch::try_new(
            schema_from_specs(&[("ts", LogicalType::TimestampMicrosecond, false)]),
            vec![Arc::new(TimestampMicrosecondArray::from(vec![i64::MIN]))],
        )
        .expect("bad ts_us");
        assert!(encode_copy_binary_batch(&bad_ts_us).is_err());

        let ts_ns_min = RecordBatch::try_new(
            schema_from_specs(&[("ts", LogicalType::TimestampNanosecond, false)]),
            vec![Arc::new(TimestampNanosecondArray::from(vec![i64::MIN]))],
        )
        .expect("ts_ns min");
        assert!(encode_copy_binary_batch(&ts_ns_min).is_ok());

        // encode_cell physical type mismatch triggers UnsupportedArrowType.
        let mut out = Vec::new();
        let str_arr = StringArray::from(vec!["oops"]);
        assert!(matches!(
            encode_cell(&mut out, &str_arr, &LogicalType::Int64, 0, 0, "id"),
            Err(PgSourceError::UnsupportedArrowType { .. })
        ));
    }

    fn decode_stream_with_chunks(
        wire: &[u8],
        schema: &SchemaRef,
        config: CopyBinaryConfig,
        chunk_sizes: &[usize],
    ) -> PgResult<Vec<RecordBatch>> {
        let mut decoder = PgCopyStreamDecoder::new(schema, config)?;
        let cancel = CancellationToken::new();
        let mut batches = Vec::new();
        let mut pos = 0usize;
        let mut idx = 0usize;
        while pos < wire.len() {
            let step = chunk_sizes.get(idx).copied().unwrap_or(1).max(1);
            let end = pos.saturating_add(step).min(wire.len());
            decoder.push_chunk_cancellable(&wire[pos..end], &mut batches, &cancel)?;
            pos = end;
            idx = (idx + 1) % chunk_sizes.len().max(1);
        }
        if let Some(last) = decoder.finish()? {
            batches.push(last);
        }
        Ok(batches)
    }

    fn rich_multi_type_batch() -> (SchemaRef, RecordBatch) {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int32, false),
            ("flag", LogicalType::Boolean, true),
            (
                "amount",
                LogicalType::Decimal {
                    precision: 12,
                    scale: 2,
                },
                true,
            ),
            ("label", LogicalType::Utf8, true),
            ("blob", LogicalType::Binary, true),
            ("created_date", LogicalType::Date32, true),
        ]);
        let dec = Decimal128Array::from(vec![Some(123_456), None, Some(-99_005), Some(0)])
            .with_precision_and_scale(12, 2)
            .expect("dec");
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![1, 2, 3, 4])),
                Arc::new(BooleanArray::from(vec![
                    Some(true),
                    None,
                    Some(false),
                    Some(true),
                ])),
                Arc::new(dec),
                Arc::new(StringArray::from(vec![
                    Some("alpha"),
                    None,
                    Some("gamma-payload-with-utf8-✓"),
                    Some(""),
                ])),
                Arc::new(BinaryArray::from_opt_vec(vec![
                    Some(b"\x00\x01\x02".as_slice()),
                    None,
                    Some(b"binary-data".as_slice()),
                    Some(b"".as_slice()),
                ])),
                Arc::new(Date32Array::from(vec![
                    Some(19_000),
                    None,
                    Some(0),
                    Some(10_957),
                ])),
            ],
        )
        .expect("batch");
        (schema, batch)
    }

    #[test]
    fn incremental_decoder_matches_decode_copy_binary_at_every_1_byte_and_random_boundary() {
        let (schema, batch) = rich_multi_type_batch();
        let mut wire = encode_copy_binary_batch(&batch).expect("encode");
        // Inject a 7-byte header extension to exercise HeaderExtension across chunk splits too.
        wire[15..19].copy_from_slice(&7_u32.to_be_bytes());
        wire.splice(19..19, [0xAA, 0xBB, 0xCC, 0xDD, 0xEE, 0xFF, 0x42]);

        let cfg = CopyBinaryConfig {
            target_batch_bytes: 48,
            ..CopyBinaryConfig::default()
        };
        let cancel = CancellationToken::new();
        let expected = decode_copy_binary(&wire, &schema, cfg, &cancel).expect("baseline");
        assert!(expected.len() >= 2, "must exercise multi-batch flushing");

        // 1. Feed 1 byte at a time across the entire wire payload.
        let one_by_one = decode_stream_with_chunks(&wire, &schema, cfg, &[1]).expect("1-byte");
        assert_eq!(one_by_one, expected);

        // 2. Split at every single possible 2-chunk boundary `0..=wire.len()`.
        for split in 0..=wire.len() {
            let mut decoder = PgCopyStreamDecoder::new(&schema, cfg).expect("dec");
            let mut out = Vec::new();
            decoder
                .push_chunk_cancellable(&wire[..split], &mut out, &cancel)
                .expect("left");
            decoder
                .push_chunk_cancellable(&wire[split..], &mut out, &cancel)
                .expect("right");
            if let Some(last) = decoder.finish().expect("finish") {
                out.push(last);
            }
            assert_eq!(out, expected, "mismatch at split offset {split}");
        }

        // 3. Deterministic pseudo-random chunk sizes (LCG) across 32 seeds.
        for seed in 1_u64..=32 {
            let mut state = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            let mut sizes = Vec::new();
            for _ in 0..64 {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1);
                sizes.push(usize::try_from((state >> 32) % 23 + 1).expect("u64 to usize"));
            }
            let got = decode_stream_with_chunks(&wire, &schema, cfg, &sizes).expect("random");
            assert_eq!(got, expected, "mismatch for random seed {seed}");
        }

        // 4. Verify max_rows cutoff parity.
        let limited_cfg = CopyBinaryConfig {
            max_rows: Some(2),
            ..cfg
        };
        let expected_limited =
            decode_copy_binary(&wire, &schema, limited_cfg, &cancel).expect("limited baseline");
        let got_limited =
            decode_stream_with_chunks(&wire, &schema, limited_cfg, &[1]).expect("limited 1-byte");
        assert_eq!(got_limited, expected_limited);
    }

    #[test]
    fn incremental_decoder_returns_exact_error_variants_for_malformed_truncated_and_trailing_inputs()
     {
        let (schema, batch) = rich_multi_type_batch();
        let valid_wire = encode_copy_binary_batch(&batch).expect("encode");

        // 1. Malformed signature -> InvalidCopyHeader { offset: 0 }.
        let mut bad_sig = valid_wire.clone();
        bad_sig[0] = b'X';
        assert!(matches!(
            decode_stream_with_chunks(&bad_sig, &schema, CopyBinaryConfig::default(), &[3]),
            Err(PgSourceError::InvalidCopyHeader { offset: 0, .. })
        ));

        // 2. Critical flags set -> InvalidCopyHeader { offset: 11 }.
        let mut crit_flags = valid_wire.clone();
        crit_flags[11..15].copy_from_slice(&0x0001_0000_u32.to_be_bytes());
        assert!(matches!(
            decode_stream_with_chunks(&crit_flags, &schema, CopyBinaryConfig::default(), &[5]),
            Err(PgSourceError::InvalidCopyHeader { offset: 11, .. })
        ));

        // 3. Oversized header extension -> LimitExceeded { offset: 15 }.
        let mut big_ext = valid_wire.clone();
        let over_ext = u32::try_from(MAX_HEADER_EXTENSION_BYTES + 1).expect("u32");
        big_ext[15..19].copy_from_slice(&over_ext.to_be_bytes());
        assert!(matches!(
            decode_stream_with_chunks(&big_ext, &schema, CopyBinaryConfig::default(), &[7]),
            Err(PgSourceError::LimitExceeded { offset: 15, .. })
        ));

        // 4. Truncated at EVERY prefix length `0..valid_wire.len()` -> UnexpectedEof.
        for cut in 0..valid_wire.len() {
            let err = decode_stream_with_chunks(
                &valid_wire[..cut],
                &schema,
                CopyBinaryConfig::default(),
                &[1],
            )
            .expect_err("truncated stream must fail");
            assert!(
                matches!(err, PgSourceError::UnexpectedEof { .. }),
                "expected UnexpectedEof at cut {cut}, got {err:?}"
            );
        }

        // 5. Oversized field -> LimitExceeded.
        let tight_field_cfg = CopyBinaryConfig {
            max_field_bytes: 4,
            ..CopyBinaryConfig::default()
        };
        assert!(matches!(
            decode_stream_with_chunks(&valid_wire, &schema, tight_field_cfg, &[2]),
            Err(PgSourceError::LimitExceeded { .. })
        ));

        // 6. Trailing bytes after `-1` EOF trailer (both same-chunk and separate-chunk) -> MalformedTuple.
        let mut trailing = valid_wire.clone();
        trailing.extend_from_slice(&[0xDE, 0xAD]);
        assert!(matches!(
            decode_stream_with_chunks(&trailing, &schema, CopyBinaryConfig::default(), &[1]),
            Err(PgSourceError::MalformedTuple { .. })
        ));
        let mut dec = PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
        let cancel = CancellationToken::new();
        let mut out = Vec::new();
        dec.push_chunk_cancellable(&valid_wire, &mut out, &cancel)
            .expect("valid");
        assert!(matches!(
            dec.push_chunk_cancellable(&[0x00], &mut out, &cancel),
            Err(PgSourceError::MalformedTuple { .. })
        ));
    }

    #[test]
    fn stream_decoder_push_chunk_cancellable_stops_on_cancellation() {
        let schema = Arc::new(Schema::new(vec![
            arrow_schema::Field::new("id", arrow_schema::DataType::Int32, false),
            arrow_schema::Field::new("label", arrow_schema::DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int32Array::from(vec![1, 2, 3, 4])),
                Arc::new(StringArray::from(vec!["a", "b", "c", "d"])),
            ],
        )
        .expect("batch");
        let wire = encode_copy_binary_batch(&batch).expect("encode");

        // 1. Pre-cancelled token returns CoreError::Cancelled without decoding any rows.
        let cancel = CancellationToken::new();
        cancel.cancel();
        let mut dec = PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
        let mut out = Vec::new();
        let err = dec
            .push_chunk_cancellable(&wire, &mut out, &cancel)
            .expect_err("cancelled push_chunk must fail");
        assert!(matches!(err, PgSourceError::Core(CoreError::Cancelled)));
        assert_eq!(dec.total_rows(), 0);
        assert_eq!(out.len(), 0);

        // 2. Active token decodes all rows cleanly.
        let active = CancellationToken::new();
        let mut dec_ok =
            PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
        let mut out_ok = Vec::new();
        dec_ok
            .push_chunk_cancellable(&wire, &mut out_ok, &active)
            .expect("active push_chunk");
        if let Some(final_batch) = dec_ok.finish().expect("finish") {
            out_ok.push(final_batch);
        }
        assert_eq!(dec_ok.total_rows(), 4);
        assert_eq!(out_ok, vec![batch]);
    }

    fn drain_builder_buffer_capacities(builders: &mut ColumnBuilders) -> Vec<Vec<usize>> {
        let batch = builders.finish_batch(None).expect("drain empty builders");
        batch
            .columns()
            .iter()
            .map(|col| {
                let data = col.to_data();
                let mut caps = Vec::with_capacity(data.buffers().len());
                for buf in data.buffers() {
                    caps.push(buf.capacity());
                }
                caps
            })
            .collect()
    }

    fn zero_capacity_buffer_capacities(schema: &SchemaRef) -> Vec<Vec<usize>> {
        let mut empty = ColumnBuilders::new(
            schema,
            CopyBinaryConfig {
                max_rows: Some(0),
                ..CopyBinaryConfig::default()
            },
            1,
        )
        .expect("empty builders");
        // Drain once so GenericByteBuilder's post-finish offsets Vec matches a drained builder.
        let _ = empty.finish_batch(None).expect("initial drain");
        drain_builder_buffer_capacities(&mut empty)
    }

    #[test]
    fn presized_multi_batch_output_parity_and_varlen_growth() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int64, false),
            ("label", LogicalType::Utf8, true),
            ("blob", LogicalType::Binary, true),
        ]);
        let row_count = 160usize;
        let ids: Vec<i64> = (0..i64::try_from(row_count).expect("i64")).collect();
        // Early batches hold tiny strings/blobs; later batches hold much wider payloads so
        // pre-sized builders must grow smoothly when payload widths increase.
        let labels: Vec<Option<String>> = (0..row_count)
            .map(|i| {
                if i.is_multiple_of(11) {
                    None
                } else if i < 60 {
                    Some(format!("s{i:02}"))
                } else {
                    Some(format!("wide-{i:04}-{}", "x".repeat(320)))
                }
            })
            .collect();
        let blobs: Vec<Option<Vec<u8>>> = (0..row_count)
            .map(|i| {
                if i.is_multiple_of(13) {
                    None
                } else if i < 60 {
                    Some(vec![u8::try_from(i % 251).expect("u8"); 8])
                } else {
                    Some(vec![u8::try_from(i % 251).expect("u8"); 256])
                }
            })
            .collect();
        let blob_refs: Vec<Option<&[u8]>> = blobs.iter().map(|b| b.as_deref()).collect();

        let original = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(StringArray::from(labels)),
                Arc::new(BinaryArray::from_opt_vec(blob_refs)),
            ],
        )
        .expect("original batch");
        let wire = encode_copy_binary_batch(&original).expect("encode");

        let cfg = CopyBinaryConfig {
            target_batch_bytes: 2048,
            ..CopyBinaryConfig::default()
        };
        let cancel = CancellationToken::new();
        let bulk_batches = decode_copy_binary(&wire, &schema, cfg, &cancel).expect("bulk decode");
        assert!(
            bulk_batches.len() >= 10,
            "expected many mid-stream flushes, got {}",
            bulk_batches.len()
        );

        let streamed_batches =
            decode_stream_with_chunks(&wire, &schema, cfg, &[37, 19, 101]).expect("stream decode");
        assert_eq!(streamed_batches, bulk_batches);

        let concatenated =
            arrow_select::concat::concat_batches(&schema, &streamed_batches).expect("concat");
        assert_eq!(concatenated, original);

        // Verify mid-stream flush reconstructs builders with non-zero capacities derived from the
        // previous batch and resets per-slot data_bytes to zero.
        let mut decoder = PgCopyStreamDecoder::new(&schema, cfg).expect("decoder");
        let cancel = CancellationToken::new();
        let mut flushed = Vec::new();
        let mut pos = 0usize;
        while pos < wire.len() && flushed.is_empty() {
            let end = (pos + 1).min(wire.len());
            decoder
                .push_chunk_cancellable(&wire[pos..end], &mut flushed, &cancel)
                .expect("push byte");
            pos = end;
        }
        assert_eq!(flushed.len(), 1, "must stop right after first batch flush");
        assert_eq!(decoder.builder_estimated_bytes(), 0);
        assert!(decoder.builders.slots.iter().all(|s| s.data_bytes == 0));

        let next_caps = drain_builder_buffer_capacities(&mut decoder.builders);
        assert!(
            next_caps[0][0] >= flushed[0].num_rows() * 8,
            "int64 builder should be pre-sized for observed row_count"
        );
        // Utf8 and Binary builders have [offsets, data] buffers.
        assert!(next_caps[1][0] > 0 && next_caps[1][1] > 0);
        assert!(next_caps[2][0] > 0 && next_caps[2][1] > 0);
        assert!(next_caps[1][1] <= cfg.target_batch_bytes + 64);
        assert!(next_caps[2][1] <= cfg.target_batch_bytes + 64);
    }

    #[test]
    fn presized_builders_respect_max_rows_and_max_decoded_bytes_caps() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int64, false),
            ("payload", LogicalType::Utf8, false),
        ]);

        // 1. max_rows = Some(0) allocates zero capacity.
        let mut zero_rows_dec = PgCopyStreamDecoder::new(
            &schema,
            CopyBinaryConfig {
                target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
                max_rows: Some(0),
                ..CopyBinaryConfig::default()
            },
        )
        .expect("zero rows decoder");
        let zero_caps = drain_builder_buffer_capacities(&mut zero_rows_dec.builders);
        // Empty StringArray always has 1 i32 offset (4 bytes) and 0 data bytes; Int64 has 0 bytes.
        assert_eq!(
            zero_caps,
            vec![vec![0], vec![4, 0]],
            "max_rows=0 must not pre-allocate buffers"
        );

        // 2. Small sample max_rows = Some(5) with 4 MiB target_batch_bytes does not over-allocate.
        let mut sample_dec = PgCopyStreamDecoder::new(
            &schema,
            CopyBinaryConfig {
                target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
                max_rows: Some(5),
                ..CopyBinaryConfig::default()
            },
        )
        .expect("sample decoder");
        let sample_caps = drain_builder_buffer_capacities(&mut sample_dec.builders);
        // Arrow aligns MutableBuffer allocations to 64 bytes.
        assert!(
            sample_caps[0][0] > 0 && sample_caps[0][0] <= 128,
            "int64 sample buffer should be bounded for 5 rows, got {}",
            sample_caps[0][0]
        );
        assert!(
            sample_caps[1][1] > 0 && sample_caps[1][1] <= 5 * INITIAL_VARLEN_BYTES_PER_ROW + 64,
            "utf8 sample data buffer should be bounded for 5 rows, got {}",
            sample_caps[1][1]
        );

        // 3. Tight max_decoded_bytes clamps initial pre-allocation well below target_batch_bytes.
        let mut budget_dec = PgCopyStreamDecoder::new(
            &schema,
            CopyBinaryConfig {
                target_batch_bytes: DEFAULT_TARGET_BATCH_BYTES,
                max_decoded_bytes: Some(1024),
                ..CopyBinaryConfig::default()
            },
        )
        .expect("budget decoder");
        let budget_caps = drain_builder_buffer_capacities(&mut budget_dec.builders);
        let total_budget_cap: usize = budget_caps.iter().flatten().sum();
        assert!(
            total_budget_cap > 0 && total_budget_cap <= 1024 + 3 * 64,
            "initial pre-allocation must stay within max_decoded_bytes (+64B/buffer alignment), got {total_budget_cap}"
        );

        // 4. Mid-stream flush at exact max_rows cutoff skips next-batch pre-allocation.
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3, 4, 5, 6])),
                Arc::new(StringArray::from(vec![
                    "aaaaaaaaaaaaaaaaaaaaaaaa",
                    "bbbbbbbbbbbbbbbbbbbbbbbb",
                    "cccccccccccccccccccccccc",
                    "dddddddddddddddddddddddd",
                    "eeeeeeeeeeeeeeeeeeeeeeee",
                    "ffffffffffffffffffffffff",
                ])),
            ],
        )
        .expect("batch");
        let wire = encode_copy_binary_batch(&batch).expect("encode");
        // Each row has estimated_bytes = 8 + 24 = 32 bytes; 3 rows = 96 >= 96 triggers flush at row 3.
        let mut exact_cutoff_dec = PgCopyStreamDecoder::new(
            &schema,
            CopyBinaryConfig {
                target_batch_bytes: 96,
                max_rows: Some(3),
                ..CopyBinaryConfig::default()
            },
        )
        .expect("exact cutoff decoder");
        let mut out = Vec::new();
        let cancel = CancellationToken::new();
        exact_cutoff_dec
            .push_chunk_cancellable(&wire, &mut out, &cancel)
            .expect("push chunk");
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].num_rows(), 3);
        assert!(exact_cutoff_dec.is_stopped_at_max_rows());
        let after_cutoff_caps = drain_builder_buffer_capacities(&mut exact_cutoff_dec.builders);
        assert_eq!(
            after_cutoff_caps,
            zero_capacity_buffer_capacities(&schema),
            "flush at exact max_rows cutoff must leave zero trailing capacity"
        );
    }

    #[test]
    fn finish_leaves_zero_trailing_builder_capacity_and_resets_data_bytes() {
        let (schema, batch) = rich_multi_type_batch();
        let wire = encode_copy_binary_batch(&batch).expect("encode");
        let cfg = CopyBinaryConfig {
            target_batch_bytes: 48,
            ..CopyBinaryConfig::default()
        };

        let mut decoder = PgCopyStreamDecoder::new(&schema, cfg).expect("decoder");
        let cancel = CancellationToken::new();
        let mut out = Vec::new();
        decoder
            .push_chunk_cancellable(&wire, &mut out, &cancel)
            .expect("push");
        let last = decoder.finish().expect("finish");
        if let Some(final_batch) = last {
            out.push(final_batch);
        }
        assert_ne!(out.len(), 0);
        assert_eq!(decoder.builder_estimated_bytes(), 0);
        assert!(
            decoder.builders.slots.iter().all(|s| s.data_bytes == 0),
            "finish() must reset all per-slot data_bytes to zero"
        );

        let trailing_caps = drain_builder_buffer_capacities(&mut decoder.builders);
        assert_eq!(
            trailing_caps,
            zero_capacity_buffer_capacities(&schema),
            "finish() must not retain trailing builder buffers"
        );
    }

    #[expect(clippy::too_many_lines)]
    fn mixed_19_type_batch(n: usize) -> (SchemaRef, RecordBatch) {
        let schema = schema_from_specs(&[
            ("c_bool", LogicalType::Boolean, true),
            ("c_i8", LogicalType::Int8, false),
            ("c_i16", LogicalType::Int16, false),
            ("c_i32", LogicalType::Int32, false),
            ("c_i64", LogicalType::Int64, false),
            ("c_u8", LogicalType::UInt8, false),
            ("c_f32", LogicalType::Float32, false),
            ("c_f64", LogicalType::Float64, false),
            (
                "c_dec",
                LogicalType::Decimal {
                    precision: 18,
                    scale: 4,
                },
                true,
            ),
            ("c_utf8", LogicalType::Utf8, true),
            ("c_large_utf8", LogicalType::LargeUtf8, true),
            ("c_bin", LogicalType::Binary, true),
            ("c_large_bin", LogicalType::LargeBinary, true),
            ("c_fsb", LogicalType::FixedSizeBinary(4), false),
            ("c_uuid", LogicalType::Uuid, false),
            ("c_date", LogicalType::Date32, false),
            ("c_time", LogicalType::Time64Nanosecond, false),
            ("c_ts_us", LogicalType::TimestampMicrosecond, false),
            ("c_ts_ns", LogicalType::TimestampNanosecond, false),
        ]);
        let dec_vals: Vec<Option<i128>> = (0..n)
            .map(|i| Some(i128::try_from(i).expect("i128") * 10_000 + 42))
            .collect();
        let dec = Decimal128Array::from(dec_vals)
            .with_precision_and_scale(18, 4)
            .expect("dec");
        let fsb = FixedSizeBinaryArray::try_from_iter((0..n).map(|i| {
            let b = u8::try_from(i).expect("u8");
            [b, b.wrapping_add(1), b.wrapping_add(2), b.wrapping_add(3)]
        }))
        .expect("fsb");
        let uuids = FixedSizeBinaryArray::try_from_iter((0..n).map(|i| {
            let b = u8::try_from(i).expect("u8");
            [b; 16]
        }))
        .expect("uuid");

        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(BooleanArray::from(
                    (0..n)
                        .map(|i| Some(i.is_multiple_of(2)))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Int8Array::from(
                    (0..n)
                        .map(|i| i8::try_from(i).expect("i8"))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Int16Array::from(
                    (0..n)
                        .map(|i| i16::try_from(i).expect("i16"))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Int32Array::from(
                    (0..n)
                        .map(|i| i32::try_from(i).expect("i32"))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Int64Array::from(
                    (0..n)
                        .map(|i| i64::try_from(i).expect("i64"))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(UInt8Array::from(
                    (0..n)
                        .map(|i| u8::try_from(i).expect("u8"))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Float32Array::from(
                    (0..n)
                        .map(|i| f32::from(u16::try_from(i).expect("u16")) * 1.5)
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Float64Array::from(
                    (0..n)
                        .map(|i| f64::from(u32::try_from(i).expect("u32")) * 2.5)
                        .collect::<Vec<_>>(),
                )),
                Arc::new(dec),
                Arc::new(StringArray::from(
                    (0..n)
                        .map(|i| Some(format!("utf8-{i}-payload")))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(LargeStringArray::from(
                    (0..n)
                        .map(|i| Some(format!("large-utf8-{i}-{}", "z".repeat(48))))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(BinaryArray::from_iter_values(
                    (0..n).map(|i| vec![u8::try_from(i).expect("u8"); 24]),
                )),
                Arc::new(LargeBinaryArray::from_iter_values(
                    (0..n).map(|i| vec![u8::try_from(i).expect("u8"); 64]),
                )),
                Arc::new(fsb),
                Arc::new(uuids),
                Arc::new(Date32Array::from(
                    (0..n)
                        .map(|i| 19_000 + i32::try_from(i).expect("i32"))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Time64NanosecondArray::from(
                    (0..n)
                        .map(|i| i64::try_from(i).expect("i64") * 1_000_000_000)
                        .collect::<Vec<_>>(),
                )),
                Arc::new(TimestampMicrosecondArray::from(
                    (0..n)
                        .map(|i| 1_700_000_000_000_000 + i64::try_from(i).expect("i64") * 1_000)
                        .collect::<Vec<_>>(),
                )),
                Arc::new(TimestampNanosecondArray::from(
                    (0..n)
                        .map(|i| {
                            1_700_000_000_000_000_000 + i64::try_from(i).expect("i64") * 1_000_000
                        })
                        .collect::<Vec<_>>(),
                )),
            ],
        )
        .expect("mixed batch");
        (schema, batch)
    }

    #[test]
    fn presized_builders_handle_mixed_logical_types() {
        let (schema, original) = mixed_19_type_batch(32);

        // Verify all 19 LogicalType builders receive initial pre-sized capacity.
        let cfg = CopyBinaryConfig {
            target_batch_bytes: 16 * 1024,
            ..CopyBinaryConfig::default()
        };
        let mut init_dec = PgCopyStreamDecoder::new(&schema, cfg).expect("init decoder");
        let init_caps = drain_builder_buffer_capacities(&mut init_dec.builders);
        assert_eq!(init_caps.len(), 19);
        for (idx, col_caps) in init_caps.iter().enumerate() {
            assert!(
                col_caps.iter().all(|&cap| cap > 0),
                "column {idx} should have non-zero pre-sized buffers, got {col_caps:?}"
            );
        }

        let wire = encode_copy_binary_batch(&original).expect("encode");
        let small_batch_cfg = CopyBinaryConfig {
            target_batch_bytes: 1024,
            ..CopyBinaryConfig::default()
        };
        let mut decoder = PgCopyStreamDecoder::new(&schema, small_batch_cfg).expect("decoder");
        let cancel = CancellationToken::new();
        let mut batches = Vec::new();
        decoder
            .push_chunk_cancellable(&wire, &mut batches, &cancel)
            .expect("push");
        if let Some(last) = decoder.finish().expect("finish") {
            batches.push(last);
        }
        assert!(
            batches.len() >= 4,
            "expected multi-batch output for mixed schema, got {}",
            batches.len()
        );
        let merged = arrow_select::concat::concat_batches(&schema, &batches).expect("concat");
        assert_eq!(merged, original);

        let after_finish_caps = drain_builder_buffer_capacities(&mut decoder.builders);
        assert_eq!(
            after_finish_caps,
            zero_capacity_buffer_capacities(&schema),
            "mixed schema finish() must leave zero trailing capacity"
        );
    }

    #[test]
    fn borrowed_slice_decoding_leaves_pending_empty_and_unallocated_on_aligned_chunks() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int64, false),
            ("label", LogicalType::Utf8, false),
        ]);
        let row_count = 32usize;
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(
                    (0..i64::try_from(row_count).expect("i64")).collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    (0..row_count)
                        .map(|i| format!("aligned-row-{i:04}-{}", "x".repeat(48)))
                        .collect::<Vec<_>>(),
                )),
            ],
        )
        .expect("batch");

        // Build wire bytes with a 64-byte header extension and record exact tuple boundaries.
        let ext_len = 64usize;
        let mut wire = Vec::new();
        encode_copy_binary_header(&mut wire);
        wire[15..19].copy_from_slice(&u32::try_from(ext_len).expect("u32").to_be_bytes());
        wire.extend(std::iter::repeat_n(0x5Au8, ext_len));

        let header_end = wire.len();
        encode_copy_binary_tuples(&batch, &mut wire).expect("encode tuples");
        let tuples_end = wire.len();
        encode_copy_binary_trailer(&mut wire);

        // 1. Single complete wire slice allocates zero capacity in `self.pending`.
        let cancel = CancellationToken::new();
        let mut single_dec =
            PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
        let mut single_out = Vec::new();
        single_dec
            .push_chunk_cancellable(&wire, &mut single_out, &cancel)
            .expect("push full");
        assert_eq!(single_dec.pending_bytes(), 0);
        assert_eq!(
            single_dec.pending.capacity(),
            0,
            "complete wire chunk must not allocate self.pending"
        );
        if let Some(last) = single_dec.finish().expect("finish") {
            single_out.push(last);
        }
        assert_eq!(single_out, vec![batch.clone()]);

        // 2. Tuple-aligned chunks + split HeaderExtension leave `self.pending` empty and unallocated.
        // Each tuple has identical wire size: 2 (ncols) + 4+8 (int64) + 4+65 (utf8) = 83 bytes.
        let tuple_wire_len = (tuples_end - header_end) / row_count;
        assert_eq!((tuples_end - header_end) % row_count, 0);

        let mut aligned_dec =
            PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
        let mut aligned_out = Vec::new();
        // Feed 19-byte header + first 20 bytes of extension, then remaining 44 bytes in two pieces.
        for slice in [
            &wire[..PGCOPY_HEADER_LEN + 20],
            &wire[PGCOPY_HEADER_LEN + 20..PGCOPY_HEADER_LEN + 45],
            &wire[PGCOPY_HEADER_LEN + 45..header_end],
        ] {
            aligned_dec
                .push_chunk_cancellable(slice, &mut aligned_out, &cancel)
                .expect("push header/ext");
            assert_eq!(aligned_dec.pending_bytes(), 0);
            assert_eq!(
                aligned_dec.pending.capacity(),
                0,
                "HeaderExtension skipping must not allocate self.pending"
            );
        }
        // Feed 4 tuples per chunk, then EOF trailer.
        let group_bytes = tuple_wire_len * 4;
        let mut pos = header_end;
        while pos < tuples_end {
            let end = (pos + group_bytes).min(tuples_end);
            aligned_dec
                .push_chunk_cancellable(&wire[pos..end], &mut aligned_out, &cancel)
                .expect("push aligned tuples");
            assert_eq!(aligned_dec.pending_bytes(), 0);
            assert_eq!(
                aligned_dec.pending.capacity(),
                0,
                "tuple-aligned chunks must not allocate self.pending"
            );
            pos = end;
        }
        aligned_dec
            .push_chunk_cancellable(&wire[tuples_end..], &mut aligned_out, &cancel)
            .expect("push trailer");
        assert_eq!(aligned_dec.pending_bytes(), 0);
        assert_eq!(aligned_dec.pending.capacity(), 0);
        if let Some(last) = aligned_dec.finish().expect("finish") {
            aligned_out.push(last);
        }
        assert_eq!(aligned_out, vec![batch]);
    }

    #[test]
    fn boundary_carry_copies_only_incomplete_token_and_bounds_pending_bytes() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int64, false),
            ("payload", LogicalType::Utf8, false),
        ]);
        let row_count = 128usize;
        let payload_str = "v".repeat(200);
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(
                    (0..i64::try_from(row_count).expect("i64")).collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(vec![payload_str.as_str(); row_count])),
            ],
        )
        .expect("batch");
        let wire = encode_copy_binary_batch(&batch).expect("encode");

        // 1. Multi-chunk decoding with fixed 4 KiB chunks keeps pending_bytes and pending.capacity
        // strictly smaller than chunk_size (bounded by a single field payload, never the whole chunk).
        let chunk_size = 4096usize;
        assert!(wire.len() > chunk_size * 4);
        let mut dec = PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
        let cancel = CancellationToken::new();
        let mut out = Vec::new();
        let mut max_pending = 0usize;
        for chunk in wire.chunks(chunk_size) {
            dec.push_chunk_cancellable(chunk, &mut out, &cancel)
                .expect("push chunk");
            assert!(
                dec.pending_bytes() < chunk_size,
                "pending_bytes ({}) must stay strictly smaller than chunk_size ({chunk_size})",
                dec.pending_bytes()
            );
            assert!(
                dec.pending.capacity() < chunk_size,
                "pending capacity ({}) must stay strictly smaller than chunk_size ({chunk_size}); \
                 unconditional chunk copying would allocate >= chunk_size",
                dec.pending.capacity()
            );
            max_pending = max_pending.max(dec.pending_bytes());
        }
        assert!(
            max_pending > 0 && max_pending < 200,
            "expected non-zero boundary carry smaller than one 200B field, got {max_pending}"
        );
        if let Some(last) = dec.finish().expect("finish") {
            out.push(last);
        }
        assert_eq!(out, vec![batch]);
    }

    #[test]
    fn split_zero_len_field_and_large_carry_buffer_shrink_behave_cleanly() {
        // 1. Splitting a 4-byte zero-length field across two chunks where chunk 2 ends right
        // after the 4-byte length still completes the zero-length field eagerly.
        let empty_schema = schema_from_specs(&[("s", LogicalType::Utf8, false)]);
        let empty_batch = RecordBatch::try_new(
            Arc::clone(&empty_schema),
            vec![Arc::new(StringArray::from(vec![""]))],
        )
        .expect("empty str batch");
        let empty_wire = encode_copy_binary_batch(&empty_batch).expect("encode empty");
        // Layout: 19 header + 2 tuple header + 4 field length (0) + 2 EOF trailer.
        let split_mid_len = PGCOPY_HEADER_LEN + 2 + 2;
        let end_of_len = PGCOPY_HEADER_LEN + 2 + 4;
        let mut zero_len_dec = PgCopyStreamDecoder::new(
            &empty_schema,
            CopyBinaryConfig {
                max_rows: Some(1),
                ..CopyBinaryConfig::default()
            },
        )
        .expect("dec");
        let cancel = CancellationToken::new();
        let mut zero_len_out = Vec::new();
        zero_len_dec
            .push_chunk_cancellable(&empty_wire[..split_mid_len], &mut zero_len_out, &cancel)
            .expect("chunk 1");
        assert_eq!(zero_len_dec.pending_bytes(), 2);
        zero_len_dec
            .push_chunk_cancellable(
                &empty_wire[split_mid_len..end_of_len],
                &mut zero_len_out,
                &cancel,
            )
            .expect("chunk 2");
        assert_eq!(zero_len_dec.pending_bytes(), 0);
        assert_eq!(zero_len_dec.total_rows(), 1);
        assert!(zero_len_dec.is_stopped_at_max_rows());
        let final_batch = zero_len_dec.finish().expect("finish").expect("batch");
        assert_eq!(final_batch, empty_batch);

        // 3. Large split field (>256 KiB) shrinks `self.pending` back to MAX_RETAINED_PENDING_CAPACITY.
        let big_len = MAX_RETAINED_PENDING_CAPACITY * 4 + 4096;
        let big_str = "b".repeat(big_len);
        let big_batch = RecordBatch::try_new(
            Arc::clone(&empty_schema),
            vec![Arc::new(StringArray::from(vec![big_str.as_str()]))],
        )
        .expect("big batch");
        let big_wire = encode_copy_binary_batch(&big_batch).expect("encode big");
        let big_split = PGCOPY_HEADER_LEN + 2 + 4 + big_len - 1024;
        let mut big_dec =
            PgCopyStreamDecoder::new(&empty_schema, CopyBinaryConfig::default()).expect("dec");
        let mut big_out = Vec::new();
        big_dec
            .push_chunk_cancellable(&big_wire[..big_split], &mut big_out, &cancel)
            .expect("big chunk 1");
        assert_eq!(big_dec.pending_bytes(), big_len - 1024);
        big_dec
            .push_chunk_cancellable(&big_wire[big_split..], &mut big_out, &cancel)
            .expect("big chunk 2");
        assert_eq!(big_dec.pending_bytes(), 0);
        assert!(
            big_dec.pending.capacity() <= MAX_RETAINED_PENDING_CAPACITY,
            "carry buffer capacity ({}) must shrink to <= {MAX_RETAINED_PENDING_CAPACITY} after large token",
            big_dec.pending.capacity()
        );
        if let Some(last) = big_dec.finish().expect("finish") {
            big_out.push(last);
        }
        assert_eq!(big_out, vec![big_batch]);
    }

    #[test]
    fn fast_path_mid_tuple_fallback_matches_single_slice_at_every_split_offset() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int64, false),
            ("opt_num", LogicalType::Int32, true),
            ("label", LogicalType::Utf8, false),
            ("opt_text", LogicalType::Utf8, true),
            ("flag", LogicalType::Boolean, false),
        ]);
        let row_count = 12usize;
        let ids: Vec<i64> = (0..i64::try_from(row_count).expect("i64")).collect();
        let opt_nums: Vec<Option<i32>> = (0..row_count)
            .map(|i| (!i.is_multiple_of(3)).then(|| i32::try_from(i * 100).expect("i32")))
            .collect();
        let labels: Vec<String> = (0..row_count)
            .map(|i| {
                if i.is_multiple_of(4) {
                    String::new()
                } else {
                    format!("row-label-{i:03}")
                }
            })
            .collect();
        let opt_texts: Vec<Option<String>> = (0..row_count)
            .map(|i| i.is_multiple_of(2).then(|| format!("optional-{i:02}")))
            .collect();
        let flags: Vec<bool> = (0..row_count).map(|i| i % 2 == 1).collect();

        let original = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(ids)),
                Arc::new(Int32Array::from(opt_nums)),
                Arc::new(StringArray::from(labels)),
                Arc::new(StringArray::from(opt_texts)),
                Arc::new(BooleanArray::from(flags)),
            ],
        )
        .expect("batch");

        let wire = encode_copy_binary_batch(&original).expect("encode");
        let cfg = CopyBinaryConfig {
            target_batch_bytes: 128,
            ..CopyBinaryConfig::default()
        };
        let cancel = CancellationToken::new();
        let expected_batches = decode_copy_binary(&wire, &schema, cfg, &cancel).expect("baseline");

        // Split at every byte offset across the entire wire payload (covering header, tuple
        // headers, 4-byte field lengths, NULL markers, zero-length fields, field payloads,
        // and EOF trailer) so the fast path parks and resumes at every possible boundary.
        for split in 0..=wire.len() {
            let mut dec = PgCopyStreamDecoder::new(&schema, cfg).expect("dec");
            let mut out = Vec::new();
            dec.push_chunk_cancellable(&wire[..split], &mut out, &cancel)
                .expect("chunk 1");
            dec.push_chunk_cancellable(&wire[split..], &mut out, &cancel)
                .expect("chunk 2");
            assert_eq!(
                dec.pending_bytes(),
                0,
                "pending must be empty after full stream at split={split}"
            );
            if let Some(last) = dec.finish().expect("finish") {
                out.push(last);
            }
            assert_eq!(
                out, expected_batches,
                "batch boundaries and contents must be byte-identical at split={split}"
            );
        }
    }

    #[test]
    #[expect(clippy::too_many_lines)]
    fn fast_path_preserves_exact_error_offsets_and_indices() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int64, false),
            ("name", LogicalType::Utf8, false),
            ("code", LogicalType::Int32, false),
        ]);
        let base_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3])),
                Arc::new(StringArray::from(vec!["alpha", "beta", "gamma"])),
                Arc::new(Int32Array::from(vec![10, 20, 30])),
            ],
        )
        .expect("batch");

        let mut prefix_wire = Vec::new();
        encode_copy_binary_header(&mut prefix_wire);
        encode_copy_binary_tuples(&base_batch, &mut prefix_wire).expect("tuples");
        let row3_offset = prefix_wire.len();
        let cancel = CancellationToken::new();

        // 1. MalformedTuple: wrong field count on row 3.
        {
            let mut wire = prefix_wire.clone();
            wire.extend_from_slice(&2_i16.to_be_bytes());
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            let err = dec
                .push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect_err("wrong ncols");
            assert!(
                matches!(
                    err,
                    PgSourceError::MalformedTuple {
                        row_index: 3,
                        offset,
                        ..
                    } if offset == row3_offset
                ),
                "unexpected error: {err:?}"
            );
        }

        // 2. MalformedTuple: invalid negative field count (< -1) on row 3.
        {
            let mut wire = prefix_wire.clone();
            wire.extend_from_slice(&(-2_i16).to_be_bytes());
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            let err = dec
                .push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect_err("negative ncols");
            assert!(
                matches!(
                    err,
                    PgSourceError::MalformedTuple {
                        row_index: 3,
                        offset,
                        ..
                    } if offset == row3_offset
                ),
                "unexpected error: {err:?}"
            );
        }

        // 3. MalformedTuple: trailing bytes after -1 EOF trailer.
        {
            let mut wire = prefix_wire.clone();
            encode_copy_binary_trailer(&mut wire);
            let trailer_end_offset = wire.len();
            wire.push(0x42);
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            let err = dec
                .push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect_err("trailing bytes after EOF");
            assert!(
                matches!(
                    err,
                    PgSourceError::MalformedTuple {
                        row_index: 3,
                        offset,
                        ..
                    } if offset == trailer_end_offset
                ),
                "unexpected error: {err:?}"
            );
        }

        // 4. MalformedField: invalid negative field length (-2) at row 3, col 1.
        {
            let mut wire = prefix_wire.clone();
            wire.extend_from_slice(&3_i16.to_be_bytes());
            wire.extend_from_slice(&8_i32.to_be_bytes());
            wire.extend_from_slice(&4_i64.to_be_bytes());
            let col1_offset = wire.len();
            wire.extend_from_slice(&(-2_i32).to_be_bytes());
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            let err = dec
                .push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect_err("negative field len");
            assert!(
                matches!(
                    err,
                    PgSourceError::MalformedField {
                        row_index: 3,
                        col_index: 1,
                        ref column,
                        offset,
                        ..
                    } if column == "name" && offset == col1_offset
                ),
                "unexpected error: {err:?}"
            );
        }

        // 5. MalformedField: unexpected NULL on non-nullable column at row 3, col 2.
        {
            let mut wire = prefix_wire.clone();
            wire.extend_from_slice(&3_i16.to_be_bytes());
            wire.extend_from_slice(&8_i32.to_be_bytes());
            wire.extend_from_slice(&4_i64.to_be_bytes());
            wire.extend_from_slice(&4_i32.to_be_bytes());
            wire.extend_from_slice(b"good");
            let col2_offset = wire.len();
            wire.extend_from_slice(&(-1_i32).to_be_bytes());
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            let err = dec
                .push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect_err("null on non-nullable");
            assert!(
                matches!(
                    err,
                    PgSourceError::MalformedField {
                        row_index: 3,
                        col_index: 2,
                        ref column,
                        offset,
                        ..
                    } if column == "code" && offset == col2_offset
                ),
                "unexpected error: {err:?}"
            );
        }

        // 6. MalformedField: invalid UTF-8 payload at row 3, col 1.
        {
            let mut wire = prefix_wire.clone();
            wire.extend_from_slice(&3_i16.to_be_bytes());
            wire.extend_from_slice(&8_i32.to_be_bytes());
            wire.extend_from_slice(&4_i64.to_be_bytes());
            let col1_offset = wire.len();
            wire.extend_from_slice(&2_i32.to_be_bytes());
            wire.extend_from_slice(&[0xFF, 0xFE]);
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            let err = dec
                .push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect_err("invalid utf8");
            assert!(
                matches!(
                    err,
                    PgSourceError::MalformedField {
                        row_index: 3,
                        col_index: 1,
                        ref column,
                        offset,
                        ..
                    } if column == "name" && offset == col1_offset
                ),
                "unexpected error: {err:?}"
            );
        }

        // 7. LimitExceeded: field_len > max_field_bytes at row 3, col 1.
        {
            let mut wire = prefix_wire.clone();
            wire.extend_from_slice(&3_i16.to_be_bytes());
            wire.extend_from_slice(&8_i32.to_be_bytes());
            wire.extend_from_slice(&4_i64.to_be_bytes());
            let col1_offset = wire.len();
            wire.extend_from_slice(&17_i32.to_be_bytes());
            let mut dec = PgCopyStreamDecoder::new(
                &schema,
                CopyBinaryConfig {
                    max_field_bytes: 16,
                    ..CopyBinaryConfig::default()
                },
            )
            .expect("dec");
            let mut out = Vec::new();
            let err = dec
                .push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect_err("exceeds max_field_bytes");
            assert!(
                matches!(
                    err,
                    PgSourceError::LimitExceeded { offset, .. } if offset == col1_offset
                ),
                "unexpected error: {err:?}"
            );
        }

        // 8. UnexpectedEof: truncated mid-field-length and mid-field-payload after contiguous rows.
        {
            let mut wire = prefix_wire.clone();
            wire.extend_from_slice(&3_i16.to_be_bytes());
            wire.extend_from_slice(&8_i32.to_be_bytes());
            wire.extend_from_slice(&4_i64.to_be_bytes());
            let col1_len_offset = wire.len();
            wire.extend_from_slice(&[0x00, 0x00]); // only 2 of 4 length bytes
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            dec.push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect("push partial len");
            let err = dec.finish().expect_err("truncated field length");
            assert!(
                matches!(
                    err,
                    PgSourceError::UnexpectedEof {
                        offset,
                        reason: "field byte length"
                    } if offset == col1_len_offset
                ),
                "unexpected error: {err:?}"
            );
        }
        {
            let mut wire = prefix_wire;
            wire.extend_from_slice(&3_i16.to_be_bytes());
            wire.extend_from_slice(&8_i32.to_be_bytes());
            wire.extend_from_slice(&4_i64.to_be_bytes());
            wire.extend_from_slice(&10_i32.to_be_bytes());
            let payload_start_offset = wire.len();
            wire.extend_from_slice(b"short"); // only 5 of 10 payload bytes
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            dec.push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect("push partial payload");
            let err = dec.finish().expect_err("truncated payload");
            assert!(
                matches!(
                    err,
                    PgSourceError::UnexpectedEof {
                        offset,
                        reason: "truncated field payload"
                    } if offset == payload_start_offset
                ),
                "unexpected error: {err:?}"
            );
        }
    }

    #[test]
    fn fast_path_enforces_max_rows_cutoffs_in_contiguous_chunks() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int64, false),
            ("label", LogicalType::Utf8, false),
        ]);
        let total = 20usize;
        let full_batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(
                    (0..i64::try_from(total).expect("i64")).collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    (0..total)
                        .map(|i| format!("row-{i:04}"))
                        .collect::<Vec<_>>(),
                )),
            ],
        )
        .expect("batch");
        let mut wire = encode_copy_binary_batch(&full_batch).expect("encode");
        // Append trailing garbage after EOF trailer to confirm StoppedAtMaxRows ignores tail bytes.
        wire.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]);
        let cancel = CancellationToken::new();

        // max_rows = Some(0) stops immediately with zero rows and zero pending bytes.
        {
            let mut dec = PgCopyStreamDecoder::new(
                &schema,
                CopyBinaryConfig {
                    max_rows: Some(0),
                    ..CopyBinaryConfig::default()
                },
            )
            .expect("dec");
            let mut out = Vec::new();
            dec.push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect("push max_rows=0");
            assert!(dec.is_stopped_at_max_rows());
            assert_eq!(dec.total_rows(), 0);
            assert_eq!(dec.pending_bytes(), 0);
            assert!(dec.finish().expect("finish").is_none());
            assert_eq!(out.len(), 0);
        }

        // max_rows = Some(7) with small target_batch_bytes stops cleanly at row 7.
        {
            let cfg = CopyBinaryConfig {
                target_batch_bytes: 64,
                max_rows: Some(7),
                ..CopyBinaryConfig::default()
            };
            let mut dec = PgCopyStreamDecoder::new(&schema, cfg).expect("dec");
            let mut out = Vec::new();
            dec.push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect("push max_rows=7");
            assert!(dec.is_stopped_at_max_rows());
            assert_eq!(dec.total_rows(), 7);
            assert_eq!(dec.pending_bytes(), 0);
            if let Some(last) = dec.finish().expect("finish") {
                out.push(last);
            }
            let merged = arrow_select::concat::concat_batches(&schema, &out).expect("concat");
            assert_eq!(merged, full_batch.slice(0, 7));
        }
    }

    #[test]
    fn fast_path_respects_cancellation_on_large_contiguous_chunks() {
        let schema = schema_from_specs(&[
            ("id", LogicalType::Int64, false),
            ("label", LogicalType::Utf8, false),
        ]);
        let row_count = 600usize;
        let batch = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(Int64Array::from(
                    (0..i64::try_from(row_count).expect("i64")).collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    (0..row_count)
                        .map(|i| format!("cancel-row-{i:04}"))
                        .collect::<Vec<_>>(),
                )),
            ],
        )
        .expect("batch");
        let wire = encode_copy_binary_batch(&batch).expect("encode");

        // 1. Pre-cancelled token rejects before decoding any row.
        {
            let cancel = CancellationToken::new();
            cancel.cancel();
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            let err = dec
                .push_chunk_cancellable(&wire, &mut out, &cancel)
                .expect_err("pre-cancelled");
            assert!(matches!(err, PgSourceError::Core(CoreError::Cancelled)));
            assert_eq!(dec.total_rows(), 0);
        }

        // 2. Cancel between large contiguous chunks (> FAST_PATH_CANCEL_CHECK_STRIDE rows).
        {
            let cancel = CancellationToken::new();
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            let mid = wire.len() / 2;
            dec.push_chunk_cancellable(&wire[..mid], &mut out, &cancel)
                .expect("first half");
            let rows_before_cancel = dec.total_rows();
            assert!(
                rows_before_cancel >= FAST_PATH_CANCEL_CHECK_STRIDE,
                "expected first half to decode at least {FAST_PATH_CANCEL_CHECK_STRIDE} rows, got {rows_before_cancel}"
            );
            cancel.cancel();
            let err = dec
                .push_chunk_cancellable(&wire[mid..], &mut out, &cancel)
                .expect_err("second half cancelled");
            assert!(matches!(err, PgSourceError::Core(CoreError::Cancelled)));
            assert_eq!(dec.total_rows(), rows_before_cancel);
        }

        // 3. Direct drain_contiguous_tuples call observes cancelled token immediately.
        {
            let cancel = CancellationToken::new();
            let mut dec =
                PgCopyStreamDecoder::new(&schema, CopyBinaryConfig::default()).expect("dec");
            let mut out = Vec::new();
            dec.push_chunk_cancellable(&wire[..PGCOPY_HEADER_LEN], &mut out, &cancel)
                .expect("header");
            assert_eq!(dec.state, DecoderState::TupleHeader);
            cancel.cancel();
            let mut cursor = 0usize;
            let err = dec
                .drain_contiguous_tuples(&wire[PGCOPY_HEADER_LEN..], &mut cursor, &mut out, &cancel)
                .expect_err("direct fast path cancelled");
            assert!(matches!(err, PgSourceError::Core(CoreError::Cancelled)));
            assert_eq!(dec.total_rows(), 0);
        }
    }

    #[test]
    fn list_1d_arrays_round_trip_through_copy_binary_and_reject_multidim() {
        use arrow_array::builder::ListBuilder;

        let schema = Arc::new(arrow_schema::Schema::new(vec![
            LogicalType::list(LogicalType::Utf8)
                .expect("list utf8")
                .to_arrow_field("tags", true)
                .expect("tags field"),
            LogicalType::list(LogicalType::Int32)
                .expect("list int32")
                .to_arrow_field("scores", true)
                .expect("scores field"),
        ]));

        let mut tags_builder = ListBuilder::new(StringBuilder::new());
        tags_builder.values().append_value("dr.chen@clinic.org");
        tags_builder.values().append_value("vip-9021");
        tags_builder.append(true);
        // Empty array
        tags_builder.append(true);
        // Array with null element
        tags_builder.values().append_value("+1-555-0192");
        tags_builder.values().append_null();
        tags_builder.append(true);
        // Row-level NULL
        tags_builder.append_null();

        let mut scores_builder = ListBuilder::new(Int32Builder::new());
        scores_builder.values().append_value(10);
        scores_builder.values().append_value(20);
        scores_builder.append(true);
        scores_builder.append(true);
        scores_builder.values().append_null();
        scores_builder.values().append_value(42);
        scores_builder.append(true);
        scores_builder.append_null();

        let input = RecordBatch::try_new(
            Arc::clone(&schema),
            vec![
                Arc::new(tags_builder.finish()),
                Arc::new(scores_builder.finish()),
            ],
        )
        .expect("input batch");

        let wire = encode_copy_binary(std::slice::from_ref(&input)).expect("encode list batch");
        let cancel = CancellationToken::new();
        let decoded = decode_copy_binary(&wire, &schema, CopyBinaryConfig::default(), &cancel)
            .expect("decode list batch");
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0], input);

        // Verify multidimensional binary array (ndim = 2) is explicitly rejected.
        let mut bad_wire = Vec::new();
        bad_wire.extend_from_slice(PGCOPY_SIGNATURE);
        bad_wire.extend_from_slice(&0_u32.to_be_bytes());
        bad_wire.extend_from_slice(&0_u32.to_be_bytes());
        bad_wire.extend_from_slice(&1_i16.to_be_bytes()); // 1 col
        let mut bad_arr = Vec::new();
        bad_arr.extend_from_slice(&2_i32.to_be_bytes()); // ndim = 2
        bad_arr.extend_from_slice(&0_i32.to_be_bytes()); // hasnull
        bad_arr.extend_from_slice(&25_i32.to_be_bytes()); // text oid
        write_field(&mut bad_wire, &bad_arr, 0).expect("write bad arr");
        bad_wire.extend_from_slice(&(-1_i16).to_be_bytes());

        let one_col_schema = Arc::new(arrow_schema::Schema::new(vec![
            LogicalType::list(LogicalType::Utf8)
                .expect("list utf8")
                .to_arrow_field("tags", true)
                .expect("tags field"),
        ]));
        let err = decode_copy_binary(
            &bad_wire,
            &one_col_schema,
            CopyBinaryConfig::default(),
            &cancel,
        )
        .expect_err("2D array must be rejected");
        assert!(err.to_string().contains("multidimensional"));

        // Verify NULL element (len = -1) is rejected when wire header claims hasnull == 0.
        let mut bad_null_wire = Vec::new();
        bad_null_wire.extend_from_slice(PGCOPY_SIGNATURE);
        bad_null_wire.extend_from_slice(&0_u32.to_be_bytes());
        bad_null_wire.extend_from_slice(&0_u32.to_be_bytes());
        bad_null_wire.extend_from_slice(&1_i16.to_be_bytes());
        let mut bad_null_arr = Vec::new();
        bad_null_arr.extend_from_slice(&1_i32.to_be_bytes()); // ndim = 1
        bad_null_arr.extend_from_slice(&0_i32.to_be_bytes()); // hasnull = 0
        bad_null_arr.extend_from_slice(&25_i32.to_be_bytes()); // text oid
        bad_null_arr.extend_from_slice(&1_i32.to_be_bytes()); // dim = 1
        bad_null_arr.extend_from_slice(&1_i32.to_be_bytes()); // lbound = 1
        bad_null_arr.extend_from_slice(&(-1_i32).to_be_bytes()); // NULL element!
        write_field(&mut bad_null_wire, &bad_null_arr, 0).expect("write bad null arr");
        bad_null_wire.extend_from_slice(&(-1_i16).to_be_bytes());
        let err = decode_copy_binary(
            &bad_null_wire,
            &one_col_schema,
            CopyBinaryConfig::default(),
            &cancel,
        )
        .expect_err("NULL element with hasnull=0 must be rejected");
        assert!(err.to_string().contains("hasnull=0"));
    }
}
