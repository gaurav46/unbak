//! Control-plane watermark tracking, predicate composition, and Arrow-level filtering for
//! [`unbak_policy::TableMode::Incremental`] tables.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use arrow_array::types::{
    Date32Type, Int8Type, Int16Type, Int32Type, Int64Type, TimestampMicrosecondType,
    TimestampNanosecondType, UInt8Type,
};
use arrow_array::{Array, ArrowPrimitiveType, BooleanArray, PrimitiveArray, RecordBatch};
use arrow_schema::{DataType, SchemaRef, TimeUnit};
use arrow_select::filter::filter_record_batch;
use async_trait::async_trait;
use jiff::Timestamp;
use jiff::civil::Date;
use unbak_core::{Error, Result as CoreResult, TableId, Transform};
use unbak_policy::RowPredicate;
use unbak_types::LogicalType;
use uuid::Uuid;

use crate::error::{Result, WorkerError};

/// Typed, orderable source watermark value tracked across partitions during an incremental run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum WatermarkValue {
    /// Signed 64-bit integer watermark (`Int8`, `Int16`, `Int32`, `Int64`, `UInt8`).
    Int(i64),
    /// Calendar date stored as days since Unix epoch (`1970-01-01`).
    DateDays(i32),
    /// UTC timestamp stored as microseconds since Unix epoch.
    TimestampMicros(i64),
    /// UTC timestamp stored as nanoseconds since Unix epoch.
    TimestampNanos(i64),
}

impl WatermarkValue {
    /// Parse a canonical string representation of a watermark using the column's [`LogicalType`].
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `raw` cannot be parsed for `logical_type` or if
    /// `logical_type` is not an orderable watermark type.
    pub fn parse(raw: &str, logical_type: &LogicalType) -> Result<Self> {
        let trimmed = raw.trim();
        match logical_type {
            LogicalType::Int8
            | LogicalType::Int16
            | LogicalType::Int32
            | LogicalType::Int64
            | LogicalType::UInt8 => trimmed.parse::<i64>().map(Self::Int).map_err(|_| {
                WorkerError::InvalidConfig("stored integer watermark is malformed".to_owned())
            }),
            LogicalType::Date32 => {
                let date: Date = trimmed.parse().map_err(|_| {
                    WorkerError::InvalidConfig("stored date watermark is malformed".to_owned())
                })?;
                let epoch = Date::constant(1970, 1, 1);
                let span = date.since(epoch).map_err(|_| {
                    WorkerError::InvalidConfig("stored date watermark out of range".to_owned())
                })?;
                Ok(Self::DateDays(span.get_days()))
            }
            LogicalType::TimestampMicrosecond => {
                let ts = parse_timestamp(trimmed)?;
                Ok(Self::TimestampMicros(ts.as_microsecond()))
            }
            LogicalType::TimestampNanosecond => {
                let ts = parse_timestamp(trimmed)?;
                let nanos = i64::try_from(ts.as_nanosecond()).map_err(|_| {
                    WorkerError::InvalidConfig(
                        "stored nanosecond timestamp watermark out of i64 range".to_owned(),
                    )
                })?;
                Ok(Self::TimestampNanos(nanos))
            }
            other => Err(WorkerError::InvalidConfig(format!(
                "column type `{other}` is not supported for incremental watermarks"
            ))),
        }
    }

    /// Format this watermark into its canonical RFC 3339 / ISO-8601 / decimal string.
    #[must_use]
    pub fn to_canonical_string(self) -> String {
        match self {
            Self::Int(v) => v.to_string(),
            Self::DateDays(days) => {
                let epoch = Date::constant(1970, 1, 1);
                epoch
                    .checked_add(jiff::ToSpan::days(i64::from(days)))
                    .map_or_else(|_| days.to_string(), |d| d.to_string())
            }
            Self::TimestampMicros(us) => {
                Timestamp::from_microsecond(us).map_or_else(|_| us.to_string(), |ts| ts.to_string())
            }
            Self::TimestampNanos(ns) => Timestamp::from_nanosecond(i128::from(ns))
                .map_or_else(|_| ns.to_string(), |ts| ts.to_string()),
        }
    }

    /// Format this watermark as a safe [`RowPredicate`] scalar literal.
    #[must_use]
    pub fn to_predicate_literal(self) -> String {
        match self {
            Self::Int(v) => v.to_string(),
            Self::DateDays(_) | Self::TimestampMicros(_) | Self::TimestampNanos(_) => {
                format!("'{}'", self.to_canonical_string())
            }
        }
    }

    /// Subtract a lookback overlap window (in seconds) using saturating arithmetic.
    #[must_use]
    pub fn subtract_lookback_seconds(self, lookback_seconds: u64) -> Self {
        if lookback_seconds == 0 {
            return self;
        }
        match self {
            Self::Int(v) => {
                let delta = i64::try_from(lookback_seconds).unwrap_or(i64::MAX);
                Self::Int(v.saturating_sub(delta))
            }
            Self::DateDays(days) => {
                let delta_days = i32::try_from(lookback_seconds / 86_400).unwrap_or(i32::MAX);
                Self::DateDays(days.saturating_sub(delta_days))
            }
            Self::TimestampMicros(us) => {
                let delta_us = i64::try_from(lookback_seconds)
                    .unwrap_or(i64::MAX)
                    .saturating_mul(1_000_000);
                Self::TimestampMicros(us.saturating_sub(delta_us))
            }
            Self::TimestampNanos(ns) => {
                let delta_ns = i64::try_from(lookback_seconds)
                    .unwrap_or(i64::MAX)
                    .saturating_mul(1_000_000_000);
                Self::TimestampNanos(ns.saturating_sub(delta_ns))
            }
        }
    }

    /// Static canonical type tag stored alongside the watermark value in the control plane.
    #[must_use]
    pub const fn type_name(self) -> &'static str {
        match self {
            Self::Int(_) => "int64",
            Self::DateDays(_) => "date32",
            Self::TimestampMicros(_) => "timestamp_us",
            Self::TimestampNanos(_) => "timestamp_ns",
        }
    }
}

fn parse_timestamp(trimmed: &str) -> Result<Timestamp> {
    if let Ok(ts) = trimmed.parse::<Timestamp>() {
        return Ok(ts);
    }
    // Accept space-separated timestamps (e.g. "2026-12-26 18:40:00", "2026-12-26 18:40:00-05:00",
    // "2026-12-26 18:40:00+05:30") and naive UTC timestamps without a trailing `Z`.
    let candidate = trimmed.replacen(' ', "T", 1);
    let has_tz = candidate
        .split_once(['T', 't'])
        .is_some_and(|(_, time_part)| {
            time_part.ends_with(['Z', 'z']) || time_part.contains(['+', '-'])
        });
    let normalized = if has_tz {
        candidate
    } else {
        format!("{candidate}Z")
    };
    normalized.parse::<Timestamp>().map_err(|_| {
        WorkerError::InvalidConfig("stored timestamp watermark is malformed".to_owned())
    })
}

/// Compose a validated watermark predicate onto an optional existing `Selection::row_predicate`.
///
/// Returns `(combined_selection_predicate, direct_watermark_predicate)`:
/// - `combined_selection_predicate` is safe for PostgreSQL pushdown via `ParsedPredicate::parse`
///   (preserving `NOT COALESCE((...), FALSE)` conjunction format when `ExcludeWhen` rules exist).
/// - `direct_watermark_predicate` is evaluated on Arrow batches inside
///   [`WatermarkFilterAndTrackTransform`] for sources without SQL pushdown (such as `mssql-bak`).
///
/// # Errors
/// Returns [`WorkerError::InvalidConfig`] if the composed predicate fails safe AST parsing.
pub fn compose_watermark_predicate(
    existing: Option<&str>,
    watermark_column: &str,
    threshold: WatermarkValue,
    inclusive: bool,
) -> Result<(String, RowPredicate)> {
    let op = if inclusive { ">=" } else { ">" };
    let literal = threshold.to_predicate_literal();
    let direct_expr = format!("{watermark_column} {op} {literal}");
    let direct_pred = RowPredicate::parse(&direct_expr).map_err(|err| {
        WorkerError::InvalidConfig(format!("failed to compile watermark predicate: {err}"))
    })?;

    let combined = match existing.map(str::trim).filter(|s| !s.is_empty()) {
        None => direct_expr,
        Some(prev) if prev.len() >= 13 && prev[..13].eq_ignore_ascii_case("NOT COALESCE(") => {
            // Preserve `source-postgres` ExcludeConjunction format:
            // `NOT COALESCE((col <= T OR col IS NULL), FALSE)` is equivalent to `col > T`.
            let neg_op = if inclusive { "<" } else { "<=" };
            let wm_exclude_inner =
                format!("{watermark_column} {neg_op} {literal} OR {watermark_column} IS NULL");
            // Validate inner predicate via RowPredicate parser.
            RowPredicate::parse(&wm_exclude_inner).map_err(|err| {
                WorkerError::InvalidConfig(format!(
                    "failed to compile negated watermark predicate: {err}"
                ))
            })?;
            format!("{prev} AND NOT COALESCE(({wm_exclude_inner}), FALSE)")
        }
        Some(prev) => format!("({prev}) AND ({direct_expr})"),
    };

    Ok((combined, direct_pred))
}

/// Thread-safe per-table high-watermark tracker shared across concurrent partition workers.
#[derive(Debug, Clone, Default)]
pub struct WatermarkTracker {
    max_value: Arc<Mutex<Option<WatermarkValue>>>,
}

impl WatermarkTracker {
    /// Create an empty watermark tracker.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a candidate source watermark value, keeping the maximum observed value.
    pub fn observe(&self, value: WatermarkValue) {
        if let Ok(mut guard) = self.max_value.lock()
            && guard.is_none_or(|current| value > current)
        {
            *guard = Some(value);
        }
    }

    /// Return the maximum source watermark value observed across all partitions so far.
    #[must_use]
    pub fn max_observed(&self) -> Option<WatermarkValue> {
        self.max_value.lock().ok().and_then(|guard| *guard)
    }
}

/// Arrow [`Transform`] placed ahead of `DeIdTransform` for [`unbak_policy::TableMode::Incremental`]
/// tables.
///
/// 1. Filters rows against the optional typed [`WatermarkValue`] threshold (ensuring sources
///    without SQL pushdown, such as `source-mssql-bak`, emit only delta rows for both integer and
///    temporal watermark columns).
/// 2. Tracks the maximum **source** watermark column value across all retained rows before
///    de-identification transforms (such as `DateShift` or hidden-column stripping) execute.
#[derive(Debug, Clone)]
pub struct WatermarkFilterAndTrackTransform {
    watermark_column: String,
    threshold: Option<(WatermarkValue, bool)>,
    tracker: WatermarkTracker,
}

impl WatermarkFilterAndTrackTransform {
    /// Construct a new watermark filter & tracker transform.
    #[must_use]
    pub fn new(
        watermark_column: String,
        threshold: Option<(WatermarkValue, bool)>,
        tracker: WatermarkTracker,
    ) -> Self {
        Self {
            watermark_column,
            threshold,
            tracker,
        }
    }
}

impl Transform for WatermarkFilterAndTrackTransform {
    fn name(&self) -> &'static str {
        "watermark_filter_and_track"
    }

    fn output_schema(&self, input: &SchemaRef) -> CoreResult<SchemaRef> {
        Ok(Arc::clone(input))
    }

    fn apply(&self, batch: RecordBatch) -> CoreResult<RecordBatch> {
        if batch.num_rows() == 0 {
            return Ok(batch);
        }

        let col_idx = batch
            .schema()
            .index_of(&self.watermark_column)
            .map_err(|_| {
                Error::data(
                    "watermark_filter_and_track",
                    format!(
                        "watermark column `{}` missing from source batch",
                        self.watermark_column
                    ),
                )
            })?;

        let filtered = if let Some((threshold, inclusive)) = self.threshold {
            let mask = evaluate_watermark_mask(
                batch.column(col_idx).as_ref(),
                &self.watermark_column,
                threshold,
                inclusive,
            )?;
            filter_record_batch(&batch, &mask)
                .map_err(|err| Error::arrow("watermark_filter_and_track", &err))?
        } else {
            batch
        };

        if filtered.num_rows() == 0 {
            return Ok(filtered);
        }

        let array = filtered.column(col_idx);
        if let Some(batch_max) = extract_max_watermark(array.as_ref(), &self.watermark_column)? {
            self.tracker.observe(batch_max);
        }

        Ok(filtered)
    }
}

fn downcast_primitive<'a, T: ArrowPrimitiveType>(
    array: &'a dyn Array,
    op: &'static str,
    array_name: &str,
) -> CoreResult<&'a PrimitiveArray<T>> {
    array
        .as_any()
        .downcast_ref::<PrimitiveArray<T>>()
        .ok_or_else(|| Error::data(op, format!("failed to downcast {array_name}")))
}

fn eval_primitive_mask<T, U>(
    array: &dyn Array,
    array_name: &str,
    threshold: U,
    inclusive: bool,
) -> CoreResult<BooleanArray>
where
    T: ArrowPrimitiveType,
    U: From<T::Native> + Ord + Copy,
{
    let arr = downcast_primitive::<T>(array, "evaluate_watermark_mask", array_name)?;
    Ok(arr
        .iter()
        .map(|opt| {
            Some(opt.is_some_and(|v| {
                let value = U::from(v);
                if inclusive {
                    value >= threshold
                } else {
                    value > threshold
                }
            }))
        })
        .collect())
}

fn max_primitive_value<T>(array: &dyn Array, array_name: &str) -> CoreResult<Option<T::Native>>
where
    T: ArrowPrimitiveType,
    T::Native: Ord,
{
    let arr = downcast_primitive::<T>(array, "extract_max_watermark", array_name)?;
    Ok(arr.iter().flatten().max())
}

fn evaluate_watermark_mask(
    array: &dyn Array,
    column_name: &str,
    threshold: WatermarkValue,
    inclusive: bool,
) -> CoreResult<BooleanArray> {
    match (array.data_type(), threshold) {
        (DataType::Int8, WatermarkValue::Int(t)) => {
            eval_primitive_mask::<Int8Type, _>(array, "Int8Array", t, inclusive)
        }
        (DataType::Int16, WatermarkValue::Int(t)) => {
            eval_primitive_mask::<Int16Type, _>(array, "Int16Array", t, inclusive)
        }
        (DataType::Int32, WatermarkValue::Int(t)) => {
            eval_primitive_mask::<Int32Type, _>(array, "Int32Array", t, inclusive)
        }
        (DataType::Int64, WatermarkValue::Int(t)) => {
            eval_primitive_mask::<Int64Type, _>(array, "Int64Array", t, inclusive)
        }
        (DataType::UInt8, WatermarkValue::Int(t)) => {
            eval_primitive_mask::<UInt8Type, _>(array, "UInt8Array", t, inclusive)
        }
        (DataType::Date32, WatermarkValue::DateDays(t)) => {
            eval_primitive_mask::<Date32Type, _>(array, "Date32Array", t, inclusive)
        }
        (DataType::Timestamp(TimeUnit::Microsecond, _), WatermarkValue::TimestampMicros(t)) => {
            eval_primitive_mask::<TimestampMicrosecondType, _>(
                array,
                "TimestampMicrosecondArray",
                t,
                inclusive,
            )
        }
        (DataType::Timestamp(TimeUnit::Nanosecond, _), WatermarkValue::TimestampNanos(t)) => {
            eval_primitive_mask::<TimestampNanosecondType, _>(
                array,
                "TimestampNanosecondArray",
                t,
                inclusive,
            )
        }
        (other, _) => Err(Error::data(
            "evaluate_watermark_mask",
            format!(
                "watermark column `{column_name}` Arrow type `{other:?}` does not match watermark threshold type"
            ),
        )),
    }
}

fn extract_max_watermark(
    array: &dyn Array,
    column_name: &str,
) -> CoreResult<Option<WatermarkValue>> {
    match array.data_type() {
        DataType::Int8 => Ok(max_primitive_value::<Int8Type>(array, "Int8Array")?
            .map(i64::from)
            .map(WatermarkValue::Int)),
        DataType::Int16 => Ok(max_primitive_value::<Int16Type>(array, "Int16Array")?
            .map(i64::from)
            .map(WatermarkValue::Int)),
        DataType::Int32 => Ok(max_primitive_value::<Int32Type>(array, "Int32Array")?
            .map(i64::from)
            .map(WatermarkValue::Int)),
        DataType::Int64 => {
            Ok(max_primitive_value::<Int64Type>(array, "Int64Array")?.map(WatermarkValue::Int))
        }
        DataType::UInt8 => Ok(max_primitive_value::<UInt8Type>(array, "UInt8Array")?
            .map(i64::from)
            .map(WatermarkValue::Int)),
        DataType::Date32 => {
            Ok(max_primitive_value::<Date32Type>(array, "Date32Array")?
                .map(WatermarkValue::DateDays))
        }
        DataType::Timestamp(TimeUnit::Microsecond, _) => Ok(max_primitive_value::<
            TimestampMicrosecondType,
        >(
            array, "TimestampMicrosecondArray"
        )?
        .map(WatermarkValue::TimestampMicros)),
        DataType::Timestamp(TimeUnit::Nanosecond, _) => {
            Ok(
                max_primitive_value::<TimestampNanosecondType>(array, "TimestampNanosecondArray")?
                    .map(WatermarkValue::TimestampNanos),
            )
        }
        other => Err(Error::data(
            "extract_max_watermark",
            format!("watermark column `{column_name}` has unsupported Arrow type `{other:?}`"),
        )),
    }
}

/// Persisted control-plane watermark state for a single `(pipeline_id, table)` binding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableWatermarkState {
    /// Source watermark column name.
    pub watermark_column: String,
    /// Canonical string representation of the committed high-watermark.
    pub watermark_value: String,
    /// Canonical type tag (`int64`, `date32`, `timestamp_us`, `timestamp_ns`).
    pub watermark_type: String,
    /// Run identifier that committed this watermark.
    pub last_run_id: Option<String>,
    /// Number of delta rows committed on that run.
    pub last_delta_rows: u64,
}

/// Control-plane watermark persistence contract used by [`crate::WorkerRunner`] during incremental
/// pipeline execution.
#[async_trait]
pub trait WatermarkStore: Send + Sync {
    /// Load the last committed watermark for `(pipeline_id, table)`, or `None` if no watermark
    /// has been committed yet (or if it was reset).
    async fn get_watermark(
        &self,
        pipeline_id: Uuid,
        table: &TableId,
    ) -> Result<Option<TableWatermarkState>>;

    /// Atomically persist the newly committed watermark for `(pipeline_id, table)` after
    /// `Sink::commit` succeeds.
    async fn upsert_watermark(
        &self,
        pipeline_id: Uuid,
        table: &TableId,
        state: TableWatermarkState,
    ) -> Result<()>;

    /// Clear the stored watermark for `(pipeline_id, table)` so the next run performs a full load.
    async fn reset_watermark(&self, pipeline_id: Uuid, table: &TableId) -> Result<()>;
}

/// Thread-safe in-memory [`WatermarkStore`] for tests and standalone worker runs.
#[derive(Debug, Default)]
pub struct InMemoryWatermarkStore {
    entries: Mutex<BTreeMap<(Uuid, TableId), TableWatermarkState>>,
}

impl InMemoryWatermarkStore {
    /// Create a new empty in-memory watermark store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl WatermarkStore for InMemoryWatermarkStore {
    async fn get_watermark(
        &self,
        pipeline_id: Uuid,
        table: &TableId,
    ) -> Result<Option<TableWatermarkState>> {
        let guard = self
            .entries
            .lock()
            .map_err(|_| WorkerError::TaskJoin("watermark store lock poisoned".to_owned()))?;
        Ok(guard.get(&(pipeline_id, table.clone())).cloned())
    }

    async fn upsert_watermark(
        &self,
        pipeline_id: Uuid,
        table: &TableId,
        state: TableWatermarkState,
    ) -> Result<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| WorkerError::TaskJoin("watermark store lock poisoned".to_owned()))?;
        guard.insert((pipeline_id, table.clone()), state);
        Ok(())
    }

    async fn reset_watermark(&self, pipeline_id: Uuid, table: &TableId) -> Result<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| WorkerError::TaskJoin("watermark store lock poisoned".to_owned()))?;
        guard.remove(&(pipeline_id, table.clone()));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use arrow_array::{
        Date32Array, Float64Array, Int8Array, Int16Array, Int32Array, Int64Array, StringArray,
        TimestampMicrosecondArray, TimestampNanosecondArray, UInt8Array,
    };
    use arrow_schema::{Field, Schema};

    use super::*;

    fn assert_mask_exact(mask: &BooleanArray, expected: &[bool]) {
        assert_eq!(mask.len(), expected.len());
        assert_eq!(
            mask.null_count(),
            0,
            "null cells must map to non-null Some(false)"
        );
        let actual: Vec<bool> = (0..mask.len())
            .map(|i| {
                assert!(mask.is_valid(i), "mask entry {i} must be non-null");
                mask.value(i)
            })
            .collect();
        assert_eq!(actual, expected);
    }

    #[test]
    fn parse_timestamp_handles_space_separated_negative_and_positive_offsets() {
        let neg = WatermarkValue::parse(
            "2026-12-26 18:40:00-05:00",
            &LogicalType::TimestampMicrosecond,
        )
        .expect("space-separated negative offset must parse");
        assert_eq!(neg.to_canonical_string(), "2026-12-26T23:40:00Z");

        let pos = WatermarkValue::parse(
            "2026-12-26 18:40:00+05:30",
            &LogicalType::TimestampMicrosecond,
        )
        .expect("space-separated positive offset must parse");
        assert_eq!(pos.to_canonical_string(), "2026-12-26T13:10:00Z");

        let naive_space =
            WatermarkValue::parse("2026-12-26 18:40:00", &LogicalType::TimestampMicrosecond)
                .expect("space-separated naive UTC must parse");
        assert_eq!(naive_space.to_canonical_string(), "2026-12-26T18:40:00Z");

        let naive_t =
            WatermarkValue::parse("2026-12-26T18:40:00", &LogicalType::TimestampMicrosecond)
                .expect("T-separated naive UTC must parse");
        assert_eq!(naive_t.to_canonical_string(), "2026-12-26T18:40:00Z");

        let lower_z =
            WatermarkValue::parse("2026-12-26 18:40:00z", &LogicalType::TimestampMicrosecond)
                .expect("space-separated lowercase z must parse");
        assert_eq!(lower_z.to_canonical_string(), "2026-12-26T18:40:00Z");
    }

    #[test]
    fn evaluate_watermark_mask_all_eight_primitive_types_bounds_and_nulls() {
        let cases: Vec<(Arc<dyn Array>, WatermarkValue)> = vec![
            (
                Arc::new(Int8Array::from(vec![Some(-5), None, Some(10), Some(20)])),
                WatermarkValue::Int(10),
            ),
            (
                Arc::new(Int16Array::from(vec![
                    Some(-500),
                    None,
                    Some(100),
                    Some(200),
                ])),
                WatermarkValue::Int(100),
            ),
            (
                Arc::new(Int32Array::from(vec![
                    Some(-10_000),
                    None,
                    Some(1_000),
                    Some(2_000),
                ])),
                WatermarkValue::Int(1_000),
            ),
            (
                Arc::new(Int64Array::from(vec![
                    Some(-1_000_000),
                    None,
                    Some(42),
                    Some(99),
                ])),
                WatermarkValue::Int(42),
            ),
            (
                Arc::new(UInt8Array::from(vec![Some(1), None, Some(10), Some(250)])),
                WatermarkValue::Int(10),
            ),
            (
                Arc::new(Date32Array::from(vec![
                    Some(19_000),
                    None,
                    Some(20_000),
                    Some(20_001),
                ])),
                WatermarkValue::DateDays(20_000),
            ),
            (
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(999),
                    None,
                    Some(1_000),
                    Some(1_001),
                ])),
                WatermarkValue::TimestampMicros(1_000),
            ),
            (
                Arc::new(
                    TimestampMicrosecondArray::from(vec![
                        Some(999),
                        None,
                        Some(1_000),
                        Some(1_001),
                    ])
                    .with_timezone("UTC"),
                ),
                WatermarkValue::TimestampMicros(1_000),
            ),
            (
                Arc::new(TimestampNanosecondArray::from(vec![
                    Some(999),
                    None,
                    Some(1_000),
                    Some(1_001),
                ])),
                WatermarkValue::TimestampNanos(1_000),
            ),
            (
                Arc::new(
                    TimestampNanosecondArray::from(vec![Some(999), None, Some(1_000), Some(1_001)])
                        .with_timezone("America/New_York"),
                ),
                WatermarkValue::TimestampNanos(1_000),
            ),
        ];

        for (array, threshold) in cases {
            let exclusive = evaluate_watermark_mask(array.as_ref(), "wm", threshold, false)
                .expect("exclusive mask must succeed");
            assert_mask_exact(&exclusive, &[false, false, false, true]);

            let inclusive = evaluate_watermark_mask(array.as_ref(), "wm", threshold, true)
                .expect("inclusive mask must succeed");
            assert_mask_exact(&inclusive, &[false, false, true, true]);
        }
    }

    #[test]
    fn evaluate_watermark_mask_handles_empty_arrays() {
        let cases: Vec<(Arc<dyn Array>, WatermarkValue)> = vec![
            (
                Arc::new(Int8Array::from(Vec::<Option<i8>>::new())),
                WatermarkValue::Int(0),
            ),
            (
                Arc::new(Int16Array::from(Vec::<Option<i16>>::new())),
                WatermarkValue::Int(0),
            ),
            (
                Arc::new(Int32Array::from(Vec::<Option<i32>>::new())),
                WatermarkValue::Int(0),
            ),
            (
                Arc::new(Int64Array::from(Vec::<Option<i64>>::new())),
                WatermarkValue::Int(0),
            ),
            (
                Arc::new(UInt8Array::from(Vec::<Option<u8>>::new())),
                WatermarkValue::Int(0),
            ),
            (
                Arc::new(Date32Array::from(Vec::<Option<i32>>::new())),
                WatermarkValue::DateDays(0),
            ),
            (
                Arc::new(TimestampMicrosecondArray::from(Vec::<Option<i64>>::new())),
                WatermarkValue::TimestampMicros(0),
            ),
            (
                Arc::new(TimestampNanosecondArray::from(Vec::<Option<i64>>::new())),
                WatermarkValue::TimestampNanos(0),
            ),
        ];

        for (array, threshold) in cases {
            let mask = evaluate_watermark_mask(array.as_ref(), "wm", threshold, true)
                .expect("empty array mask must succeed");
            assert_mask_exact(&mask, &[]);
        }
    }

    #[test]
    fn evaluate_watermark_mask_rejects_type_mismatches() {
        let int_arr = Int64Array::from(vec![Some(1), Some(2)]);
        let err = evaluate_watermark_mask(&int_arr, "id", WatermarkValue::DateDays(1), false)
            .expect_err("Int64 array with DateDays threshold must fail");
        assert!(err.to_string().contains(
            "watermark column `id` Arrow type `Int64` does not match watermark threshold type"
        ));

        let str_arr = StringArray::from(vec![Some("a")]);
        let err = evaluate_watermark_mask(&str_arr, "label", WatermarkValue::Int(1), true)
            .expect_err("Utf8 array must fail");
        assert!(err.to_string().contains(
            "watermark column `label` Arrow type `Utf8` does not match watermark threshold type"
        ));
    }

    #[test]
    fn extract_max_watermark_all_eight_primitive_types_and_timezones() {
        let cases: Vec<(Arc<dyn Array>, WatermarkValue)> = vec![
            (
                Arc::new(Int8Array::from(vec![None, Some(-10), Some(127), Some(5)])),
                WatermarkValue::Int(127),
            ),
            (
                Arc::new(Int16Array::from(vec![Some(-20), Some(300), None, Some(42)])),
                WatermarkValue::Int(300),
            ),
            (
                Arc::new(Int32Array::from(vec![Some(-5), Some(99_999), None])),
                WatermarkValue::Int(99_999),
            ),
            (
                Arc::new(Int64Array::from(vec![None, Some(-1), Some(i64::MAX)])),
                WatermarkValue::Int(i64::MAX),
            ),
            (
                Arc::new(UInt8Array::from(vec![Some(0), None, Some(255), Some(12)])),
                WatermarkValue::Int(255),
            ),
            (
                Arc::new(Date32Array::from(vec![Some(19_000), None, Some(20_500)])),
                WatermarkValue::DateDays(20_500),
            ),
            (
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(10),
                    None,
                    Some(500),
                ])),
                WatermarkValue::TimestampMicros(500),
            ),
            (
                Arc::new(
                    TimestampMicrosecondArray::from(vec![Some(10), None, Some(500)])
                        .with_timezone("UTC"),
                ),
                WatermarkValue::TimestampMicros(500),
            ),
            (
                Arc::new(TimestampNanosecondArray::from(vec![
                    Some(10),
                    None,
                    Some(9_000),
                ])),
                WatermarkValue::TimestampNanos(9_000),
            ),
            (
                Arc::new(
                    TimestampNanosecondArray::from(vec![Some(10), None, Some(9_000)])
                        .with_timezone("+02:00"),
                ),
                WatermarkValue::TimestampNanos(9_000),
            ),
        ];

        for (array, expected) in cases {
            let max = extract_max_watermark(array.as_ref(), "wm")
                .expect("extract_max_watermark must succeed");
            assert_eq!(max, Some(expected));
        }
    }

    #[test]
    fn extract_max_watermark_returns_none_for_empty_and_all_null_arrays() {
        let arrays: Vec<Arc<dyn Array>> = vec![
            Arc::new(Int8Array::from(Vec::<Option<i8>>::new())),
            Arc::new(Int8Array::from(vec![None, None])),
            Arc::new(Int16Array::from(Vec::<Option<i16>>::new())),
            Arc::new(Int16Array::from(vec![None])),
            Arc::new(Int32Array::from(Vec::<Option<i32>>::new())),
            Arc::new(Int32Array::from(vec![None])),
            Arc::new(Int64Array::from(Vec::<Option<i64>>::new())),
            Arc::new(Int64Array::from(vec![None])),
            Arc::new(UInt8Array::from(Vec::<Option<u8>>::new())),
            Arc::new(UInt8Array::from(vec![None])),
            Arc::new(Date32Array::from(Vec::<Option<i32>>::new())),
            Arc::new(Date32Array::from(vec![None])),
            Arc::new(TimestampMicrosecondArray::from(Vec::<Option<i64>>::new())),
            Arc::new(TimestampMicrosecondArray::from(vec![None]).with_timezone("UTC")),
            Arc::new(TimestampNanosecondArray::from(Vec::<Option<i64>>::new())),
            Arc::new(TimestampNanosecondArray::from(vec![None]).with_timezone("UTC")),
        ];

        for array in arrays {
            let max = extract_max_watermark(array.as_ref(), "wm")
                .expect("empty/all-null array must return Ok(None)");
            assert_eq!(max, None);
        }
    }

    #[test]
    fn extract_max_watermark_rejects_unsupported_arrow_type() {
        let arr = Float64Array::from(vec![Some(1.5), Some(2.5)]);
        let err = extract_max_watermark(&arr, "score").expect_err("Float64 array must be rejected");
        assert!(
            err.to_string()
                .contains("watermark column `score` has unsupported Arrow type `Float64`")
        );
    }

    #[test]
    fn primitive_helpers_preserve_downcast_error_messages() {
        let wrong = Int64Array::from(vec![Some(1)]);
        let mask_err = eval_primitive_mask::<Int8Type, i64>(&wrong, "Int8Array", 0, false)
            .expect_err("mismatched downcast must fail");
        assert!(
            mask_err
                .to_string()
                .contains("failed to downcast Int8Array")
        );

        let max_err = max_primitive_value::<Date32Type>(&wrong, "Date32Array")
            .expect_err("mismatched downcast must fail");
        assert!(
            max_err
                .to_string()
                .contains("failed to downcast Date32Array")
        );
    }

    #[test]
    fn watermark_transform_filters_nulls_and_tracks_max_for_date32() {
        let schema = Arc::new(Schema::new(vec![Field::new(
            "event_date",
            DataType::Date32,
            true,
        )]));
        let batch = RecordBatch::try_new(
            schema,
            vec![Arc::new(Date32Array::from(vec![
                Some(100),
                None,
                Some(200),
                Some(300),
            ]))],
        )
        .expect("valid batch");

        let tracker = WatermarkTracker::new();
        let transform = WatermarkFilterAndTrackTransform::new(
            "event_date".to_owned(),
            Some((WatermarkValue::DateDays(200), false)),
            tracker.clone(),
        );
        let filtered = transform.apply(batch).expect("transform must succeed");
        assert_eq!(filtered.num_rows(), 1);
        assert_eq!(tracker.max_observed(), Some(WatermarkValue::DateDays(300)));
    }
}
