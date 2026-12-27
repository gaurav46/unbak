//! Control-plane watermark tracking, predicate composition, and Arrow-level filtering for
//! [`unbak_policy::TableMode::Incremental`] tables.

use std::collections::BTreeMap;
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use arrow_array::builder::BooleanBufferBuilder;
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
    cached_col_idx: OnceLock<usize>,
    #[cfg(test)]
    filter_calls: Arc<AtomicUsize>,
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
            cached_col_idx: OnceLock::new(),
            #[cfg(test)]
            filter_calls: Arc::new(AtomicUsize::new(0)),
        }
    }

    #[cfg(test)]
    fn filter_call_count(&self) -> usize {
        self.filter_calls.load(Ordering::Relaxed)
    }

    fn resolve_watermark_column_index(&self, schema: &SchemaRef) -> CoreResult<usize> {
        if let Some(&idx) = self.cached_col_idx.get()
            && schema
                .fields()
                .get(idx)
                .is_some_and(|field| field.name() == &self.watermark_column)
        {
            return Ok(idx);
        }

        let idx = schema.index_of(&self.watermark_column).map_err(|_| {
            Error::data(
                "watermark_filter_and_track",
                format!(
                    "watermark column `{}` missing from source batch",
                    self.watermark_column
                ),
            )
        })?;
        let _ = self.cached_col_idx.set(idx);
        Ok(idx)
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

        let col_idx = self.resolve_watermark_column_index(batch.schema_ref())?;

        if let Some((threshold, inclusive)) = self.threshold {
            match evaluate_watermark_and_max(
                batch.column(col_idx).as_ref(),
                &self.watermark_column,
                threshold,
                inclusive,
            )? {
                WatermarkEvalOutcome::AllMatch { max_watermark } => {
                    if let Some(batch_max) = max_watermark {
                        self.tracker.observe(batch_max);
                    }
                    Ok(batch)
                }
                WatermarkEvalOutcome::NoneMatch => Ok(RecordBatch::new_empty(batch.schema())),
                WatermarkEvalOutcome::Partial {
                    mask,
                    max_watermark,
                } => {
                    #[cfg(test)]
                    self.filter_calls.fetch_add(1, Ordering::Relaxed);
                    let filtered = filter_record_batch(&batch, &mask)
                        .map_err(|err| Error::arrow("watermark_filter_and_track", &err))?;
                    if let Some(batch_max) = max_watermark {
                        self.tracker.observe(batch_max);
                    }
                    Ok(filtered)
                }
            }
        } else {
            let array = batch.column(col_idx);
            if let Some(batch_max) = extract_max_watermark(array.as_ref(), &self.watermark_column)?
            {
                self.tracker.observe(batch_max);
            }
            Ok(batch)
        }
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

#[derive(Debug)]
enum WatermarkEvalOutcome {
    AllMatch {
        max_watermark: Option<WatermarkValue>,
    },
    NoneMatch,
    Partial {
        mask: BooleanArray,
        max_watermark: Option<WatermarkValue>,
    },
}

fn eval_primitive_slice<T, V>(
    values: &[T],
    threshold: V,
    inclusive: bool,
    to_comparable: impl Fn(T) -> V,
    wrap: impl Fn(V) -> WatermarkValue,
) -> WatermarkEvalOutcome
where
    T: Copy,
    V: Copy + Ord,
{
    let Some((&first_raw, rest)) = values.split_first() else {
        return WatermarkEvalOutcome::NoneMatch;
    };

    let len = values.len();
    let first_val = to_comparable(first_raw);
    let prefix_match = if inclusive {
        first_val >= threshold
    } else {
        first_val > threshold
    };

    if prefix_match {
        // Phase 1 (all-true prefix): tight scan with no mask builder or Option branching.
        let mut max_val = first_val;
        let mut split_idx = None;
        for (offset, &raw) in rest.iter().enumerate() {
            let v = to_comparable(raw);
            let matched = if inclusive {
                v >= threshold
            } else {
                v > threshold
            };
            if !matched {
                split_idx = Some(offset + 1);
                break;
            }
            if v > max_val {
                max_val = v;
            }
        }

        let Some(idx) = split_idx else {
            return WatermarkEvalOutcome::AllMatch {
                max_watermark: Some(wrap(max_val)),
            };
        };

        // Phase 2 (partial tail): backfill matching prefix, then append remaining bits.
        let mut builder = BooleanBufferBuilder::new(len);
        builder.append_n(idx, true);
        builder.append(false);
        for &raw in &values[idx + 1..] {
            let v = to_comparable(raw);
            let matched = if inclusive {
                v >= threshold
            } else {
                v > threshold
            };
            if matched && v > max_val {
                max_val = v;
            }
            builder.append(matched);
        }
        WatermarkEvalOutcome::Partial {
            mask: BooleanArray::new(builder.finish(), None),
            max_watermark: Some(wrap(max_val)),
        }
    } else {
        // Phase 1 (all-false prefix): tight scan with no max tracking or mask builder.
        let mut first_match: Option<(usize, V)> = None;
        for (offset, &raw) in rest.iter().enumerate() {
            let v = to_comparable(raw);
            let matched = if inclusive {
                v >= threshold
            } else {
                v > threshold
            };
            if matched {
                first_match = Some((offset + 1, v));
                break;
            }
        }

        let Some((idx, mut max_val)) = first_match else {
            return WatermarkEvalOutcome::NoneMatch;
        };

        // Phase 2 (partial tail): backfill non-matching prefix, then append remaining bits.
        let mut builder = BooleanBufferBuilder::new(len);
        builder.append_n(idx, false);
        builder.append(true);
        for &raw in &values[idx + 1..] {
            let v = to_comparable(raw);
            let matched = if inclusive {
                v >= threshold
            } else {
                v > threshold
            };
            if matched && v > max_val {
                max_val = v;
            }
            builder.append(matched);
        }
        WatermarkEvalOutcome::Partial {
            mask: BooleanArray::new(builder.finish(), None),
            max_watermark: Some(wrap(max_val)),
        }
    }
}

fn eval_primitive_with_nulls<T, V>(
    mut iter: impl ExactSizeIterator<Item = Option<T>>,
    threshold: V,
    inclusive: bool,
    to_comparable: impl Fn(T) -> V,
    wrap: impl Fn(V) -> WatermarkValue,
) -> WatermarkEvalOutcome
where
    V: Copy + Ord,
{
    let len = iter.len();
    let Some(first_opt) = iter.next() else {
        return WatermarkEvalOutcome::NoneMatch;
    };

    let mut max_val: Option<V> = None;
    let prefix_match = match first_opt {
        Some(raw) => {
            let v = to_comparable(raw);
            let ok = if inclusive {
                v >= threshold
            } else {
                v > threshold
            };
            if ok {
                max_val = Some(v);
            }
            ok
        }
        None => false,
    };

    let mut mask_builder: Option<BooleanBufferBuilder> = None;

    for (offset, opt) in iter.enumerate() {
        let matched = match opt {
            Some(raw) => {
                let v = to_comparable(raw);
                let ok = if inclusive {
                    v >= threshold
                } else {
                    v > threshold
                };
                if ok && max_val.is_none_or(|cur| v > cur) {
                    max_val = Some(v);
                }
                ok
            }
            None => false,
        };

        if let Some(builder) = mask_builder.as_mut() {
            builder.append(matched);
        } else if matched != prefix_match {
            let mut builder = BooleanBufferBuilder::new(len);
            builder.append_n(offset + 1, prefix_match);
            builder.append(matched);
            mask_builder = Some(builder);
        }
    }

    if let Some(mut builder) = mask_builder {
        WatermarkEvalOutcome::Partial {
            mask: BooleanArray::new(builder.finish(), None),
            max_watermark: max_val.map(wrap),
        }
    } else if prefix_match {
        WatermarkEvalOutcome::AllMatch {
            max_watermark: max_val.map(wrap),
        }
    } else {
        WatermarkEvalOutcome::NoneMatch
    }
}

fn eval_primitive_array<P, V>(
    array: &dyn Array,
    array_name: &str,
    threshold: V,
    inclusive: bool,
    wrap: impl Fn(V) -> WatermarkValue,
) -> CoreResult<WatermarkEvalOutcome>
where
    P: ArrowPrimitiveType,
    V: From<P::Native> + Copy + Ord,
{
    let arr = downcast_primitive::<P>(array, "evaluate_watermark_mask", array_name)?;
    if arr.is_empty() || arr.null_count() == arr.len() {
        return Ok(WatermarkEvalOutcome::NoneMatch);
    }
    if arr.null_count() == 0 {
        Ok(eval_primitive_slice(
            arr.values(),
            threshold,
            inclusive,
            V::from,
            wrap,
        ))
    } else {
        Ok(eval_primitive_with_nulls(
            arr.iter(),
            threshold,
            inclusive,
            V::from,
            wrap,
        ))
    }
}

fn max_primitive_value<T>(array: &dyn Array, array_name: &str) -> CoreResult<Option<T::Native>>
where
    T: ArrowPrimitiveType,
    T::Native: Ord,
{
    let arr = downcast_primitive::<T>(array, "extract_max_watermark", array_name)?;
    if arr.is_empty() || arr.null_count() == arr.len() {
        return Ok(None);
    }
    if arr.null_count() == 0 {
        let values = arr.values();
        Ok(values
            .split_first()
            .map(|(&first, rest)| rest.iter().copied().fold(first, Ord::max)))
    } else {
        Ok(arr.iter().flatten().max())
    }
}

fn evaluate_watermark_and_max(
    array: &dyn Array,
    column_name: &str,
    threshold: WatermarkValue,
    inclusive: bool,
) -> CoreResult<WatermarkEvalOutcome> {
    match (array.data_type(), threshold) {
        (DataType::Int8, WatermarkValue::Int(t)) => eval_primitive_array::<Int8Type, _>(
            array,
            "Int8Array",
            t,
            inclusive,
            WatermarkValue::Int,
        ),
        (DataType::Int16, WatermarkValue::Int(t)) => eval_primitive_array::<Int16Type, _>(
            array,
            "Int16Array",
            t,
            inclusive,
            WatermarkValue::Int,
        ),
        (DataType::Int32, WatermarkValue::Int(t)) => eval_primitive_array::<Int32Type, _>(
            array,
            "Int32Array",
            t,
            inclusive,
            WatermarkValue::Int,
        ),
        (DataType::Int64, WatermarkValue::Int(t)) => eval_primitive_array::<Int64Type, _>(
            array,
            "Int64Array",
            t,
            inclusive,
            WatermarkValue::Int,
        ),
        (DataType::UInt8, WatermarkValue::Int(t)) => eval_primitive_array::<UInt8Type, _>(
            array,
            "UInt8Array",
            t,
            inclusive,
            WatermarkValue::Int,
        ),
        (DataType::Date32, WatermarkValue::DateDays(t)) => eval_primitive_array::<Date32Type, _>(
            array,
            "Date32Array",
            t,
            inclusive,
            WatermarkValue::DateDays,
        ),
        (DataType::Timestamp(TimeUnit::Microsecond, _), WatermarkValue::TimestampMicros(t)) => {
            eval_primitive_array::<TimestampMicrosecondType, _>(
                array,
                "TimestampMicrosecondArray",
                t,
                inclusive,
                WatermarkValue::TimestampMicros,
            )
        }
        (DataType::Timestamp(TimeUnit::Nanosecond, _), WatermarkValue::TimestampNanos(t)) => {
            eval_primitive_array::<TimestampNanosecondType, _>(
                array,
                "TimestampNanosecondArray",
                t,
                inclusive,
                WatermarkValue::TimestampNanos,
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
        ArrayRef, Date32Array, Float64Array, Int8Array, Int16Array, Int32Array, Int64Array,
        StringArray, TimestampMicrosecondArray, TimestampNanosecondArray, UInt8Array,
    };
    use arrow_schema::{Field, Schema};

    use super::*;

    fn make_batch(wm_col: ArrayRef) -> RecordBatch {
        let len = wm_col.len();
        let payloads: Vec<String> = (0..len).map(|i| format!("row-{i}")).collect();
        let schema = Arc::new(Schema::new(vec![
            Field::new("wm", wm_col.data_type().clone(), true),
            Field::new("payload", DataType::Utf8, false),
        ]));
        RecordBatch::try_new(schema, vec![wm_col, Arc::new(StringArray::from(payloads))])
            .expect("valid test batch")
    }

    fn payload_values(batch: &RecordBatch) -> Vec<String> {
        let arr = batch
            .column_by_name("payload")
            .expect("payload column")
            .as_any()
            .downcast_ref::<StringArray>()
            .expect("StringArray");
        arr.iter()
            .map(|opt| opt.expect("non-null payload").to_owned())
            .collect()
    }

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

    struct TypeMatrixCase {
        label: &'static str,
        all_match_col: ArrayRef,
        none_match_col: ArrayRef,
        partial_true_prefix_col: ArrayRef,
        partial_false_prefix_col: ArrayRef,
        all_null_col: ArrayRef,
        mixed_null_col: ArrayRef,
        threshold: WatermarkValue,
        expected_all_max: WatermarkValue,
        expected_partial_true_max: WatermarkValue,
        expected_partial_false_max: WatermarkValue,
        expected_mixed_null_max: WatermarkValue,
        expected_no_threshold_max: WatermarkValue,
    }

    fn verify_type_matrix(case: TypeMatrixCase) {
        let TypeMatrixCase {
            label,
            all_match_col,
            none_match_col,
            partial_true_prefix_col,
            partial_false_prefix_col,
            all_null_col,
            mixed_null_col,
            threshold,
            expected_all_max,
            expected_partial_true_max,
            expected_partial_false_max,
            expected_mixed_null_max,
            expected_no_threshold_max,
        } = case;
        // 1. 100%-match (exclusive)
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((threshold, false)),
            tracker.clone(),
        );
        let batch = make_batch(all_match_col);
        let orig_cols: Vec<ArrayRef> = batch.columns().to_vec();
        let out = tx.apply(batch).expect(label);
        assert_eq!(out.num_rows(), 3, "{label}: all-match row count");
        assert_eq!(
            tracker.max_observed(),
            Some(expected_all_max),
            "{label}: all-match max"
        );
        assert_eq!(
            tx.filter_call_count(),
            0,
            "{label}: all-match must skip filter_record_batch"
        );
        for (orig, actual) in orig_cols.iter().zip(out.columns().iter()) {
            assert!(
                Arc::ptr_eq(orig, actual),
                "{label}: all-match must preserve column Arc identity"
            );
        }

        // 2. 0%-match (exclusive — boundary value excluded)
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((threshold, false)),
            tracker.clone(),
        );
        let out = tx
            .apply(make_batch(Arc::clone(&none_match_col)))
            .expect(label);
        assert_eq!(out.num_rows(), 0, "{label}: none-match row count");
        assert_eq!(
            tracker.max_observed(),
            None,
            "{label}: none-match must not update tracker"
        );
        assert_eq!(
            tx.filter_call_count(),
            0,
            "{label}: none-match must skip filter_record_batch"
        );

        // 3. Inclusive boundary keeps the exact threshold row in none_match_col (last row == threshold)
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((threshold, true)),
            tracker.clone(),
        );
        let out = tx.apply(make_batch(none_match_col)).expect(label);
        assert_eq!(out.num_rows(), 1, "{label}: inclusive boundary row count");
        assert_eq!(payload_values(&out), vec!["row-2"]);
        assert_eq!(
            tracker.max_observed(),
            Some(threshold),
            "{label}: inclusive boundary max"
        );
        assert_eq!(tx.filter_call_count(), 1);

        // 4. Partial-match starting with matching prefix [match, match, no-match]
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((threshold, false)),
            tracker.clone(),
        );
        let out = tx.apply(make_batch(partial_true_prefix_col)).expect(label);
        assert_eq!(payload_values(&out), vec!["row-0", "row-1"]);
        assert_eq!(
            tracker.max_observed(),
            Some(expected_partial_true_max),
            "{label}: partial true-prefix max"
        );
        assert_eq!(tx.filter_call_count(), 1);

        // 5. Partial-match starting with non-matching prefix [no-match, no-match, match]
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((threshold, false)),
            tracker.clone(),
        );
        let out = tx.apply(make_batch(partial_false_prefix_col)).expect(label);
        assert_eq!(payload_values(&out), vec!["row-2"]);
        assert_eq!(
            tracker.max_observed(),
            Some(expected_partial_false_max),
            "{label}: partial false-prefix max"
        );
        assert_eq!(tx.filter_call_count(), 1);

        // 6. All-null with threshold -> NoneMatch fast path
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((threshold, true)),
            tracker.clone(),
        );
        let out = tx
            .apply(make_batch(Arc::clone(&all_null_col)))
            .expect(label);
        assert_eq!(out.num_rows(), 0, "{label}: all-null with threshold");
        assert_eq!(tracker.max_observed(), None);
        assert_eq!(tx.filter_call_count(), 0);

        // 7. All-null without threshold -> returns batch untouched, tracker stays None
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new("wm".to_owned(), None, tracker.clone());
        let out = tx.apply(make_batch(all_null_col)).expect(label);
        assert_eq!(out.num_rows(), 3, "{label}: all-null without threshold");
        assert_eq!(tracker.max_observed(), None);

        // 8. Mixed-null with threshold [None, below, above, None]
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((threshold, false)),
            tracker.clone(),
        );
        let out = tx
            .apply(make_batch(Arc::clone(&mixed_null_col)))
            .expect(label);
        assert_eq!(payload_values(&out), vec!["row-2"]);
        assert_eq!(
            tracker.max_observed(),
            Some(expected_mixed_null_max),
            "{label}: mixed-null max"
        );
        assert_eq!(tx.filter_call_count(), 1);

        // 9. No-threshold with mixed-null -> retains all rows, tracks max non-null
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new("wm".to_owned(), None, tracker.clone());
        let batch = make_batch(mixed_null_col);
        let orig_cols: Vec<ArrayRef> = batch.columns().to_vec();
        let out = tx.apply(batch).expect(label);
        assert_eq!(out.num_rows(), 4, "{label}: no-threshold row count");
        assert_eq!(
            tracker.max_observed(),
            Some(expected_no_threshold_max),
            "{label}: no-threshold max"
        );
        assert_eq!(tx.filter_call_count(), 0);
        for (orig, actual) in orig_cols.iter().zip(out.columns().iter()) {
            assert!(
                Arc::ptr_eq(orig, actual),
                "{label}: no-threshold must preserve column Arc identity"
            );
        }
    }

    #[test]
    fn watermark_transform_covers_all_eight_arrow_types() {
        verify_type_matrix(TypeMatrixCase {
            label: "Int8",
            all_match_col: Arc::new(Int8Array::from(vec![11, 25, 19])),
            none_match_col: Arc::new(Int8Array::from(vec![-5, 0, 10])),
            partial_true_prefix_col: Arc::new(Int8Array::from(vec![15, 30, 5])),
            partial_false_prefix_col: Arc::new(Int8Array::from(vec![1, 10, 42])),
            all_null_col: Arc::new(Int8Array::from(vec![None, None, None])),
            mixed_null_col: Arc::new(Int8Array::from(vec![None, Some(5), Some(20), None])),
            threshold: WatermarkValue::Int(10),
            expected_all_max: WatermarkValue::Int(25),
            expected_partial_true_max: WatermarkValue::Int(30),
            expected_partial_false_max: WatermarkValue::Int(42),
            expected_mixed_null_max: WatermarkValue::Int(20),
            expected_no_threshold_max: WatermarkValue::Int(20),
        });

        verify_type_matrix(TypeMatrixCase {
            label: "Int16",
            all_match_col: Arc::new(Int16Array::from(vec![101, 500, 250])),
            none_match_col: Arc::new(Int16Array::from(vec![-100, 50, 100])),
            partial_true_prefix_col: Arc::new(Int16Array::from(vec![200, 300, 99])),
            partial_false_prefix_col: Arc::new(Int16Array::from(vec![10, 100, 999])),
            all_null_col: Arc::new(Int16Array::from(vec![None, None, None])),
            mixed_null_col: Arc::new(Int16Array::from(vec![None, Some(50), Some(400), None])),
            threshold: WatermarkValue::Int(100),
            expected_all_max: WatermarkValue::Int(500),
            expected_partial_true_max: WatermarkValue::Int(300),
            expected_partial_false_max: WatermarkValue::Int(999),
            expected_mixed_null_max: WatermarkValue::Int(400),
            expected_no_threshold_max: WatermarkValue::Int(400),
        });

        verify_type_matrix(TypeMatrixCase {
            label: "Int32",
            all_match_col: Arc::new(Int32Array::from(vec![1001, 5000, 2000])),
            none_match_col: Arc::new(Int32Array::from(vec![-10, 500, 1000])),
            partial_true_prefix_col: Arc::new(Int32Array::from(vec![2000, 3000, 1000])),
            partial_false_prefix_col: Arc::new(Int32Array::from(vec![100, 1000, 9000])),
            all_null_col: Arc::new(Int32Array::from(vec![None, None, None])),
            mixed_null_col: Arc::new(Int32Array::from(vec![None, Some(500), Some(4000), None])),
            threshold: WatermarkValue::Int(1000),
            expected_all_max: WatermarkValue::Int(5000),
            expected_partial_true_max: WatermarkValue::Int(3000),
            expected_partial_false_max: WatermarkValue::Int(9000),
            expected_mixed_null_max: WatermarkValue::Int(4000),
            expected_no_threshold_max: WatermarkValue::Int(4000),
        });

        verify_type_matrix(TypeMatrixCase {
            label: "Int64",
            all_match_col: Arc::new(Int64Array::from(vec![10_001, 50_000, 20_000])),
            none_match_col: Arc::new(Int64Array::from(vec![-1, 5_000, 10_000])),
            partial_true_prefix_col: Arc::new(Int64Array::from(vec![20_000, 30_000, 10_000])),
            partial_false_prefix_col: Arc::new(Int64Array::from(vec![1, 10_000, 90_000])),
            all_null_col: Arc::new(Int64Array::from(vec![None, None, None])),
            mixed_null_col: Arc::new(Int64Array::from(vec![
                None,
                Some(5_000),
                Some(40_000),
                None,
            ])),
            threshold: WatermarkValue::Int(10_000),
            expected_all_max: WatermarkValue::Int(50_000),
            expected_partial_true_max: WatermarkValue::Int(30_000),
            expected_partial_false_max: WatermarkValue::Int(90_000),
            expected_mixed_null_max: WatermarkValue::Int(40_000),
            expected_no_threshold_max: WatermarkValue::Int(40_000),
        });

        verify_type_matrix(TypeMatrixCase {
            label: "UInt8",
            all_match_col: Arc::new(UInt8Array::from(vec![11, 250, 100])),
            none_match_col: Arc::new(UInt8Array::from(vec![0, 5, 10])),
            partial_true_prefix_col: Arc::new(UInt8Array::from(vec![20, 40, 10])),
            partial_false_prefix_col: Arc::new(UInt8Array::from(vec![0, 10, 200])),
            all_null_col: Arc::new(UInt8Array::from(vec![None, None, None])),
            mixed_null_col: Arc::new(UInt8Array::from(vec![None, Some(3), Some(150), None])),
            threshold: WatermarkValue::Int(10),
            expected_all_max: WatermarkValue::Int(250),
            expected_partial_true_max: WatermarkValue::Int(40),
            expected_partial_false_max: WatermarkValue::Int(200),
            expected_mixed_null_max: WatermarkValue::Int(150),
            expected_no_threshold_max: WatermarkValue::Int(150),
        });

        verify_type_matrix(TypeMatrixCase {
            label: "Date32",
            all_match_col: Arc::new(Date32Array::from(vec![20_001, 20_050, 20_010])),
            none_match_col: Arc::new(Date32Array::from(vec![19_000, 19_999, 20_000])),
            partial_true_prefix_col: Arc::new(Date32Array::from(vec![20_010, 20_030, 20_000])),
            partial_false_prefix_col: Arc::new(Date32Array::from(vec![19_500, 20_000, 20_090])),
            all_null_col: Arc::new(Date32Array::from(vec![None, None, None])),
            mixed_null_col: Arc::new(Date32Array::from(vec![
                None,
                Some(19_500),
                Some(20_040),
                None,
            ])),
            threshold: WatermarkValue::DateDays(20_000),
            expected_all_max: WatermarkValue::DateDays(20_050),
            expected_partial_true_max: WatermarkValue::DateDays(20_030),
            expected_partial_false_max: WatermarkValue::DateDays(20_090),
            expected_mixed_null_max: WatermarkValue::DateDays(20_040),
            expected_no_threshold_max: WatermarkValue::DateDays(20_040),
        });

        verify_type_matrix(TypeMatrixCase {
            label: "TimestampMicrosecond(UTC)",
            all_match_col: Arc::new(
                TimestampMicrosecondArray::from(vec![1_000_001, 5_000_000, 2_000_000])
                    .with_timezone("UTC"),
            ),
            none_match_col: Arc::new(
                TimestampMicrosecondArray::from(vec![0, 500_000, 1_000_000]).with_timezone("UTC"),
            ),
            partial_true_prefix_col: Arc::new(
                TimestampMicrosecondArray::from(vec![2_000_000, 3_000_000, 1_000_000])
                    .with_timezone("UTC"),
            ),
            partial_false_prefix_col: Arc::new(
                TimestampMicrosecondArray::from(vec![500_000, 1_000_000, 9_000_000])
                    .with_timezone("UTC"),
            ),
            all_null_col: Arc::new(
                TimestampMicrosecondArray::from(vec![None, None, None]).with_timezone("UTC"),
            ),
            mixed_null_col: Arc::new(
                TimestampMicrosecondArray::from(vec![None, Some(500_000), Some(4_000_000), None])
                    .with_timezone("UTC"),
            ),
            threshold: WatermarkValue::TimestampMicros(1_000_000),
            expected_all_max: WatermarkValue::TimestampMicros(5_000_000),
            expected_partial_true_max: WatermarkValue::TimestampMicros(3_000_000),
            expected_partial_false_max: WatermarkValue::TimestampMicros(9_000_000),
            expected_mixed_null_max: WatermarkValue::TimestampMicros(4_000_000),
            expected_no_threshold_max: WatermarkValue::TimestampMicros(4_000_000),
        });

        verify_type_matrix(TypeMatrixCase {
            label: "TimestampNanosecond",
            all_match_col: Arc::new(TimestampNanosecondArray::from(vec![
                1_000_000_001,
                5_000_000_000,
                2_000_000_000,
            ])),
            none_match_col: Arc::new(TimestampNanosecondArray::from(vec![
                0,
                500_000_000,
                1_000_000_000,
            ])),
            partial_true_prefix_col: Arc::new(TimestampNanosecondArray::from(vec![
                2_000_000_000,
                3_000_000_000,
                1_000_000_000,
            ])),
            partial_false_prefix_col: Arc::new(TimestampNanosecondArray::from(vec![
                500_000_000,
                1_000_000_000,
                9_000_000_000,
            ])),
            all_null_col: Arc::new(TimestampNanosecondArray::from(vec![None, None, None])),
            mixed_null_col: Arc::new(TimestampNanosecondArray::from(vec![
                None,
                Some(500_000_000),
                Some(4_000_000_000),
                None,
            ])),
            threshold: WatermarkValue::TimestampNanos(1_000_000_000),
            expected_all_max: WatermarkValue::TimestampNanos(5_000_000_000),
            expected_partial_true_max: WatermarkValue::TimestampNanos(3_000_000_000),
            expected_partial_false_max: WatermarkValue::TimestampNanos(9_000_000_000),
            expected_mixed_null_max: WatermarkValue::TimestampNanos(4_000_000_000),
            expected_no_threshold_max: WatermarkValue::TimestampNanos(4_000_000_000),
        });
    }

    #[test]
    fn watermark_transform_handles_empty_batch_and_mixed_null_none_match() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("wm", DataType::Int64, true),
            Field::new("payload", DataType::Utf8, false),
        ]));
        let empty = RecordBatch::new_empty(Arc::clone(&schema));
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((WatermarkValue::Int(10), false)),
            tracker.clone(),
        );
        let out = tx.apply(empty).expect("empty batch succeeds");
        assert_eq!(out.num_rows(), 0);
        assert_eq!(tracker.max_observed(), None);
        assert_eq!(tx.filter_call_count(), 0);

        // Mixed nulls where all non-null values are <= threshold -> NoneMatch fast path
        let mixed_below = make_batch(Arc::new(Int64Array::from(vec![
            None,
            Some(5),
            Some(10),
            None,
        ])));
        let out = tx.apply(mixed_below).expect("mixed-null none-match");
        assert_eq!(out.num_rows(), 0);
        assert_eq!(tracker.max_observed(), None);
        assert_eq!(tx.filter_call_count(), 0);
    }

    #[test]
    fn watermark_transform_reports_missing_column_and_type_mismatch_errors() {
        let batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new(
                "other",
                DataType::Int64,
                false,
            )])),
            vec![Arc::new(Int64Array::from(vec![1, 2, 3]))],
        )
        .expect("batch");
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((WatermarkValue::Int(0), false)),
            WatermarkTracker::new(),
        );
        let err = tx.apply(batch).expect_err("missing column must fail");
        assert!(
            err.to_string()
                .contains("watermark column `wm` missing from source batch"),
            "unexpected error: {err}"
        );

        // Threshold type mismatch (Date32 column vs Int threshold)
        let date_batch = make_batch(Arc::new(Date32Array::from(vec![None, None])));
        let err = tx
            .apply(date_batch)
            .expect_err("all-null type mismatch must still fail");
        assert!(
            err.to_string()
                .contains("does not match watermark threshold type"),
            "unexpected error: {err}"
        );

        // Unsupported Arrow type on no-threshold path
        let str_batch = make_batch(Arc::new(StringArray::from(vec!["a", "b"])));
        let no_thresh =
            WatermarkFilterAndTrackTransform::new("wm".to_owned(), None, WatermarkTracker::new());
        let err = no_thresh
            .apply(str_batch)
            .expect_err("unsupported Arrow type must fail");
        assert!(
            err.to_string().contains("has unsupported Arrow type"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn watermark_transform_handles_reordered_schemas_after_caching_index() {
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((WatermarkValue::Int(10), false)),
            tracker.clone(),
        );

        // Batch 1: wm at index 0 -> caches index 0
        let batch1 = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("wm", DataType::Int64, false),
                Field::new("a", DataType::Utf8, false),
            ])),
            vec![
                Arc::new(Int64Array::from(vec![11, 12])),
                Arc::new(StringArray::from(vec!["x", "y"])),
            ],
        )
        .expect("batch1");
        let out1 = tx.apply(batch1).expect("batch1");
        assert_eq!(out1.num_rows(), 2);
        assert_eq!(tracker.max_observed(), Some(WatermarkValue::Int(12)));

        // Batch 2: wm moved to index 2 -> cached index 0 name mismatches, falls back to index_of
        let batch2 = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("a", DataType::Utf8, false),
                Field::new("b", DataType::Int64, false),
                Field::new("wm", DataType::Int64, false),
            ])),
            vec![
                Arc::new(StringArray::from(vec!["p", "q"])),
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(Int64Array::from(vec![5, 25])),
            ],
        )
        .expect("batch2");
        let out2 = tx.apply(batch2).expect("batch2");
        assert_eq!(out2.num_rows(), 1);
        assert_eq!(tracker.max_observed(), Some(WatermarkValue::Int(25)));

        // Batch 3: missing wm column after cache populated -> exact missing-column error
        let batch3 = RecordBatch::try_new(
            Arc::new(Schema::new(vec![Field::new("a", DataType::Utf8, false)])),
            vec![Arc::new(StringArray::from(vec!["z"]))],
        )
        .expect("batch3");
        let err = tx
            .apply(batch3)
            .expect_err("missing wm after cache must still fail");
        assert!(
            err.to_string()
                .contains("watermark column `wm` missing from source batch"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn regression_zero_copy_fast_paths_skip_filtering_on_all_and_none_match() {
        let tracker = WatermarkTracker::new();
        let tx = WatermarkFilterAndTrackTransform::new(
            "wm".to_owned(),
            Some((WatermarkValue::Int(100), false)),
            tracker.clone(),
        );

        // 100%-match batch: must return exact input column Arcs and 0 filter calls
        let all_match_batch = RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("id", DataType::Int64, false),
                Field::new("wm", DataType::Int64, false),
                Field::new("payload", DataType::Utf8, false),
            ])),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
                Arc::new(Int64Array::from(vec![101, 105, 102, 110])),
                Arc::new(StringArray::from(vec!["a", "b", "c", "d"])),
            ],
        )
        .expect("all_match_batch");
        let orig_cols: Vec<ArrayRef> = all_match_batch.columns().to_vec();
        let out_all = tx.apply(all_match_batch).expect("all_match");
        assert_eq!(out_all.num_rows(), 4);
        assert_eq!(tx.filter_call_count(), 0);
        assert_eq!(tracker.max_observed(), Some(WatermarkValue::Int(110)));
        for (orig, actual) in orig_cols.iter().zip(out_all.columns().iter()) {
            assert!(
                Arc::ptr_eq(orig, actual),
                "100%-match batch must be returned zero-copy without filter_record_batch"
            );
        }

        // 0%-match batch: must return empty batch with matching schema and 0 filter calls
        let none_match_batch = RecordBatch::try_new(
            Arc::clone(out_all.schema_ref()),
            vec![
                Arc::new(Int64Array::from(vec![5, 6, 7])),
                Arc::new(Int64Array::from(vec![50, 99, 100])),
                Arc::new(StringArray::from(vec!["e", "f", "g"])),
            ],
        )
        .expect("none_match_batch");
        assert!(matches!(
            evaluate_watermark_and_max(
                none_match_batch.column(1).as_ref(),
                "wm",
                WatermarkValue::Int(100),
                false,
            )
            .expect("eval"),
            WatermarkEvalOutcome::NoneMatch
        ));
        let out_none = tx.apply(none_match_batch).expect("none_match");
        assert_eq!(out_none.num_rows(), 0);
        assert_eq!(out_none.schema(), out_all.schema());
        assert_eq!(
            tx.filter_call_count(),
            0,
            "0%-match batch must skip filter_record_batch"
        );
        assert_eq!(tracker.max_observed(), Some(WatermarkValue::Int(110)));

        // Partial-match batch: calls filter_record_batch exactly once and updates tracker
        let partial_batch = RecordBatch::try_new(
            Arc::clone(out_all.schema_ref()),
            vec![
                Arc::new(Int64Array::from(vec![8, 9, 10])),
                Arc::new(Int64Array::from(vec![99, 150, 100])),
                Arc::new(StringArray::from(vec!["h", "i", "j"])),
            ],
        )
        .expect("partial_batch");
        let out_partial = tx.apply(partial_batch).expect("partial");
        assert_eq!(out_partial.num_rows(), 1);
        assert_eq!(payload_values(&out_partial), vec!["i"]);
        assert_eq!(tx.filter_call_count(), 1);
        assert_eq!(tracker.max_observed(), Some(WatermarkValue::Int(150)));
    }

    #[test]
    fn evaluate_watermark_and_max_all_eight_primitive_types_bounds_and_nulls() {
        let cases: Vec<(Arc<dyn Array>, WatermarkValue, WatermarkValue)> = vec![
            (
                Arc::new(Int8Array::from(vec![Some(-5), None, Some(10), Some(20)])),
                WatermarkValue::Int(10),
                WatermarkValue::Int(20),
            ),
            (
                Arc::new(Int16Array::from(vec![
                    Some(-500),
                    None,
                    Some(100),
                    Some(200),
                ])),
                WatermarkValue::Int(100),
                WatermarkValue::Int(200),
            ),
            (
                Arc::new(Int32Array::from(vec![
                    Some(-10_000),
                    None,
                    Some(1_000),
                    Some(2_000),
                ])),
                WatermarkValue::Int(1_000),
                WatermarkValue::Int(2_000),
            ),
            (
                Arc::new(Int64Array::from(vec![
                    Some(-1_000_000),
                    None,
                    Some(42),
                    Some(99),
                ])),
                WatermarkValue::Int(42),
                WatermarkValue::Int(99),
            ),
            (
                Arc::new(UInt8Array::from(vec![Some(1), None, Some(10), Some(250)])),
                WatermarkValue::Int(10),
                WatermarkValue::Int(250),
            ),
            (
                Arc::new(Date32Array::from(vec![
                    Some(19_000),
                    None,
                    Some(20_000),
                    Some(20_001),
                ])),
                WatermarkValue::DateDays(20_000),
                WatermarkValue::DateDays(20_001),
            ),
            (
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(999),
                    None,
                    Some(1_000),
                    Some(1_001),
                ])),
                WatermarkValue::TimestampMicros(1_000),
                WatermarkValue::TimestampMicros(1_001),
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
                WatermarkValue::TimestampMicros(1_001),
            ),
            (
                Arc::new(TimestampNanosecondArray::from(vec![
                    Some(999),
                    None,
                    Some(1_000),
                    Some(1_001),
                ])),
                WatermarkValue::TimestampNanos(1_000),
                WatermarkValue::TimestampNanos(1_001),
            ),
            (
                Arc::new(
                    TimestampNanosecondArray::from(vec![Some(999), None, Some(1_000), Some(1_001)])
                        .with_timezone("America/New_York"),
                ),
                WatermarkValue::TimestampNanos(1_000),
                WatermarkValue::TimestampNanos(1_001),
            ),
        ];

        for (array, threshold, expected_max) in cases {
            let exclusive = evaluate_watermark_and_max(array.as_ref(), "wm", threshold, false)
                .expect("exclusive evaluation must succeed");
            match exclusive {
                WatermarkEvalOutcome::Partial {
                    mask,
                    max_watermark,
                } => {
                    assert_mask_exact(&mask, &[false, false, false, true]);
                    assert_eq!(max_watermark, Some(expected_max));
                }
                other => panic!("expected Partial for exclusive case, got {other:?}"),
            }

            let inclusive = evaluate_watermark_and_max(array.as_ref(), "wm", threshold, true)
                .expect("inclusive evaluation must succeed");
            match inclusive {
                WatermarkEvalOutcome::Partial {
                    mask,
                    max_watermark,
                } => {
                    assert_mask_exact(&mask, &[false, false, true, true]);
                    assert_eq!(max_watermark, Some(expected_max));
                }
                other => panic!("expected Partial for inclusive case, got {other:?}"),
            }
        }
    }

    #[test]
    fn evaluate_watermark_and_max_handles_empty_arrays() {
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
            let outcome = evaluate_watermark_and_max(array.as_ref(), "wm", threshold, true)
                .expect("empty array evaluation must succeed");
            assert!(
                matches!(outcome, WatermarkEvalOutcome::NoneMatch),
                "expected NoneMatch for empty array, got {outcome:?}"
            );
        }
    }

    #[test]
    fn evaluate_watermark_and_max_rejects_type_mismatches() {
        let int_arr = Int64Array::from(vec![Some(1), Some(2)]);
        let err = evaluate_watermark_and_max(&int_arr, "id", WatermarkValue::DateDays(1), false)
            .expect_err("Int64 array with DateDays threshold must fail");
        assert!(err.to_string().contains(
            "watermark column `id` Arrow type `Int64` does not match watermark threshold type"
        ));

        let str_arr = StringArray::from(vec![Some("a")]);
        let err = evaluate_watermark_and_max(&str_arr, "label", WatermarkValue::Int(1), true)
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
        let mask_err = eval_primitive_array::<Int8Type, i64>(
            &wrong,
            "Int8Array",
            0,
            false,
            WatermarkValue::Int,
        )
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
