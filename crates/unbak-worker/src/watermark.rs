//! Control-plane watermark tracking, predicate composition, and Arrow-level filtering for
//! [`unbak_policy::TableMode::Incremental`] tables.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use arrow_array::{
    Array, BooleanArray, Date32Array, Int8Array, Int16Array, Int32Array, Int64Array, RecordBatch,
    TimestampMicrosecondArray, TimestampNanosecondArray, UInt8Array,
};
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

fn evaluate_watermark_mask(
    array: &dyn Array,
    column_name: &str,
    threshold: WatermarkValue,
    inclusive: bool,
) -> CoreResult<BooleanArray> {
    let cmp_i64 = |v: i64, t: i64| if inclusive { v >= t } else { v > t };
    let cmp_i32 = |v: i32, t: i32| if inclusive { v >= t } else { v > t };

    match (array.data_type(), threshold) {
        (DataType::Int8, WatermarkValue::Int(t)) => {
            let arr = array.as_any().downcast_ref::<Int8Array>().ok_or_else(|| {
                Error::data("evaluate_watermark_mask", "failed to downcast Int8Array")
            })?;
            Ok(arr
                .iter()
                .map(|opt| Some(opt.is_some_and(|v| cmp_i64(i64::from(v), t))))
                .collect())
        }
        (DataType::Int16, WatermarkValue::Int(t)) => {
            let arr = array.as_any().downcast_ref::<Int16Array>().ok_or_else(|| {
                Error::data("evaluate_watermark_mask", "failed to downcast Int16Array")
            })?;
            Ok(arr
                .iter()
                .map(|opt| Some(opt.is_some_and(|v| cmp_i64(i64::from(v), t))))
                .collect())
        }
        (DataType::Int32, WatermarkValue::Int(t)) => {
            let arr = array.as_any().downcast_ref::<Int32Array>().ok_or_else(|| {
                Error::data("evaluate_watermark_mask", "failed to downcast Int32Array")
            })?;
            Ok(arr
                .iter()
                .map(|opt| Some(opt.is_some_and(|v| cmp_i64(i64::from(v), t))))
                .collect())
        }
        (DataType::Int64, WatermarkValue::Int(t)) => {
            let arr = array.as_any().downcast_ref::<Int64Array>().ok_or_else(|| {
                Error::data("evaluate_watermark_mask", "failed to downcast Int64Array")
            })?;
            Ok(arr
                .iter()
                .map(|opt| Some(opt.is_some_and(|v| cmp_i64(v, t))))
                .collect())
        }
        (DataType::UInt8, WatermarkValue::Int(t)) => {
            let arr = array.as_any().downcast_ref::<UInt8Array>().ok_or_else(|| {
                Error::data("evaluate_watermark_mask", "failed to downcast UInt8Array")
            })?;
            Ok(arr
                .iter()
                .map(|opt| Some(opt.is_some_and(|v| cmp_i64(i64::from(v), t))))
                .collect())
        }
        (DataType::Date32, WatermarkValue::DateDays(t)) => {
            let arr = array
                .as_any()
                .downcast_ref::<Date32Array>()
                .ok_or_else(|| {
                    Error::data("evaluate_watermark_mask", "failed to downcast Date32Array")
                })?;
            Ok(arr
                .iter()
                .map(|opt| Some(opt.is_some_and(|v| cmp_i32(v, t))))
                .collect())
        }
        (DataType::Timestamp(TimeUnit::Microsecond, _), WatermarkValue::TimestampMicros(t)) => {
            let arr = array
                .as_any()
                .downcast_ref::<TimestampMicrosecondArray>()
                .ok_or_else(|| {
                    Error::data(
                        "evaluate_watermark_mask",
                        "failed to downcast TimestampMicrosecondArray",
                    )
                })?;
            Ok(arr
                .iter()
                .map(|opt| Some(opt.is_some_and(|v| cmp_i64(v, t))))
                .collect())
        }
        (DataType::Timestamp(TimeUnit::Nanosecond, _), WatermarkValue::TimestampNanos(t)) => {
            let arr = array
                .as_any()
                .downcast_ref::<TimestampNanosecondArray>()
                .ok_or_else(|| {
                    Error::data(
                        "evaluate_watermark_mask",
                        "failed to downcast TimestampNanosecondArray",
                    )
                })?;
            Ok(arr
                .iter()
                .map(|opt| Some(opt.is_some_and(|v| cmp_i64(v, t))))
                .collect())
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
        DataType::Int8 => {
            let arr = array.as_any().downcast_ref::<Int8Array>().ok_or_else(|| {
                Error::data("extract_max_watermark", "failed to downcast Int8Array")
            })?;
            Ok(arr
                .iter()
                .flatten()
                .map(i64::from)
                .max()
                .map(WatermarkValue::Int))
        }
        DataType::Int16 => {
            let arr = array.as_any().downcast_ref::<Int16Array>().ok_or_else(|| {
                Error::data("extract_max_watermark", "failed to downcast Int16Array")
            })?;
            Ok(arr
                .iter()
                .flatten()
                .map(i64::from)
                .max()
                .map(WatermarkValue::Int))
        }
        DataType::Int32 => {
            let arr = array.as_any().downcast_ref::<Int32Array>().ok_or_else(|| {
                Error::data("extract_max_watermark", "failed to downcast Int32Array")
            })?;
            Ok(arr
                .iter()
                .flatten()
                .map(i64::from)
                .max()
                .map(WatermarkValue::Int))
        }
        DataType::Int64 => {
            let arr = array.as_any().downcast_ref::<Int64Array>().ok_or_else(|| {
                Error::data("extract_max_watermark", "failed to downcast Int64Array")
            })?;
            Ok(arr.iter().flatten().max().map(WatermarkValue::Int))
        }
        DataType::UInt8 => {
            let arr = array.as_any().downcast_ref::<UInt8Array>().ok_or_else(|| {
                Error::data("extract_max_watermark", "failed to downcast UInt8Array")
            })?;
            Ok(arr
                .iter()
                .flatten()
                .map(i64::from)
                .max()
                .map(WatermarkValue::Int))
        }
        DataType::Date32 => {
            let arr = array
                .as_any()
                .downcast_ref::<Date32Array>()
                .ok_or_else(|| {
                    Error::data("extract_max_watermark", "failed to downcast Date32Array")
                })?;
            Ok(arr.iter().flatten().max().map(WatermarkValue::DateDays))
        }
        DataType::Timestamp(TimeUnit::Microsecond, _) => {
            let arr = array
                .as_any()
                .downcast_ref::<TimestampMicrosecondArray>()
                .ok_or_else(|| {
                    Error::data(
                        "extract_max_watermark",
                        "failed to downcast TimestampMicrosecondArray",
                    )
                })?;
            Ok(arr
                .iter()
                .flatten()
                .max()
                .map(WatermarkValue::TimestampMicros))
        }
        DataType::Timestamp(TimeUnit::Nanosecond, _) => {
            let arr = array
                .as_any()
                .downcast_ref::<TimestampNanosecondArray>()
                .ok_or_else(|| {
                    Error::data(
                        "extract_max_watermark",
                        "failed to downcast TimestampNanosecondArray",
                    )
                })?;
            Ok(arr
                .iter()
                .flatten()
                .max()
                .map(WatermarkValue::TimestampNanos))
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
    use super::*;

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
}
