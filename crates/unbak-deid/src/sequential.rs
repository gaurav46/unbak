//! Monotonically increasing sequential integer generation (`sequential_integer`) for Arrow
//! integer arrays and scalar leaf values.
//!
//! Supports `Int8`, `Int16`, `Int32`, `Int64`, and `UInt8`.
//!
//! - Uses a lock-free per-column [`SequentialCounter`] backed by [`AtomicU64`] scoped to a single
//!   [`crate::DeidTransform`] instance (per partition) so consecutive `RecordBatch` executions
//!   within that instance emit strictly increasing, duplicate-free values across batches.
//! - **Partition scope (ADR 0010):** `SequentialCounter` is initialized at `0` per
//!   `DeidTransform` instance. In multi-partition runs or partition retries, each partition starts
//!   from `start`, so emitted values are **per-partition monotonic and not globally unique across
//!   partitions** until coordinator-backed sequence range leasing is implemented. Within a single
//!   partition, concurrent batch scheduling on the same `DeidTransform` reserves disjoint ranges
//!   atomically via `compare_exchange_weak`, so row-to-integer assignment follows batch scheduling
//!   order.
//! - Rejects non-integer Arrow arrays with [`DeidError::UnsupportedType`].
//! - Fails closed with [`DeidError::IntegerOverflow`] when the next emitted value would exceed
//!   the target integer type's representable range (never wraps silently).
//! - Preserves SQL `NULL` rows without advancing the counter when `preserve_nulls == true`, and
//!   assigns sequential values to `NULL` rows when `preserve_nulls == false`.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use arrow_array::builder::PrimitiveBuilder;
use arrow_array::types::{Int8Type, Int16Type, Int32Type, Int64Type, UInt8Type};
use arrow_array::{Array, ArrayRef, ArrowPrimitiveType};
use arrow_schema::DataType;
use unbak_policy::PolicyError;

use crate::error::{DeidError, Result};

const OP_SEQUENTIAL_INTEGER: &str = "sequential_integer";

/// Lock-free monotonic per-column sequence counter shared across streaming Arrow batches within a
/// single [`crate::DeidTransform`] (per-partition) instance.
///
/// Under ADR 0010 multi-partition execution or partition retries, each partition constructs its
/// own counter starting at `start`; values are therefore per-partition monotonic and **not**
/// globally unique across partitions until coordinator-backed range leasing is implemented.
#[derive(Debug)]
pub struct SequentialCounter {
    start: i64,
    step: i64,
    emitted: AtomicU64,
}

impl SequentialCounter {
    /// Construct a new counter starting at `start` with strictly positive increment `step`.
    ///
    /// # Errors
    /// Returns [`DeidError::Policy`] if `step <= 0`.
    pub fn new(column: &str, start: i64, step: i64) -> Result<Self> {
        if step <= 0 {
            return Err(DeidError::Policy(PolicyError::InvalidRule {
                table: "<runtime>".to_owned(),
                column: column.to_owned(),
                reason: format!(
                    "`sequential_integer` requires a strictly positive `step` (>= 1), got {step}"
                ),
            }));
        }
        Ok(Self {
            start,
            step,
            emitted: AtomicU64::new(0),
        })
    }

    /// Atomically reserve `count` consecutive sequence values within `[type_min, type_max]`,
    /// returning the starting sequence value for this reservation.
    ///
    /// Fails closed without advancing the counter if any reserved value would fall outside
    /// `[type_min, type_max]` or overflow `i128` / `u64`.
    fn reserve_range(
        &self,
        column: &str,
        count: usize,
        type_min: i128,
        type_max: i128,
    ) -> Result<i128> {
        if count == 0 {
            return Ok(i128::from(self.start));
        }
        let count_u64 = u64::try_from(count).map_err(|_| DeidError::IntegerOverflow {
            column: column.to_owned(),
            operation: OP_SEQUENTIAL_INTEGER,
        })?;
        let start_i128 = i128::from(self.start);
        let step_i128 = i128::from(self.step);

        loop {
            let current = self.emitted.load(Ordering::Acquire);
            let next_emitted =
                current
                    .checked_add(count_u64)
                    .ok_or_else(|| DeidError::IntegerOverflow {
                        column: column.to_owned(),
                        operation: OP_SEQUENTIAL_INTEGER,
                    })?;
            let first_offset = i128::from(current).checked_mul(step_i128).ok_or_else(|| {
                DeidError::IntegerOverflow {
                    column: column.to_owned(),
                    operation: OP_SEQUENTIAL_INTEGER,
                }
            })?;
            let first_val =
                start_i128
                    .checked_add(first_offset)
                    .ok_or_else(|| DeidError::IntegerOverflow {
                        column: column.to_owned(),
                        operation: OP_SEQUENTIAL_INTEGER,
                    })?;
            let last_idx = next_emitted - 1;
            let last_offset = i128::from(last_idx).checked_mul(step_i128).ok_or_else(|| {
                DeidError::IntegerOverflow {
                    column: column.to_owned(),
                    operation: OP_SEQUENTIAL_INTEGER,
                }
            })?;
            let last_val =
                start_i128
                    .checked_add(last_offset)
                    .ok_or_else(|| DeidError::IntegerOverflow {
                        column: column.to_owned(),
                        operation: OP_SEQUENTIAL_INTEGER,
                    })?;

            if first_val < type_min
                || first_val > type_max
                || last_val < type_min
                || last_val > type_max
            {
                return Err(DeidError::IntegerOverflow {
                    column: column.to_owned(),
                    operation: OP_SEQUENTIAL_INTEGER,
                });
            }

            if self
                .emitted
                .compare_exchange_weak(current, next_emitted, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return Ok(first_val);
            }
        }
    }

    /// Reserve and return the next single `i64` sequence value (used by semi-structured/regex leaf rules).
    ///
    /// # Errors
    /// Returns [`DeidError::IntegerOverflow`] if the next value would overflow `i64`.
    pub(crate) fn next_i64(&self, column: &str) -> Result<i64> {
        let val = self.reserve_range(column, 1, i128::from(i64::MIN), i128::from(i64::MAX))?;
        i64::try_from(val).map_err(|_| DeidError::IntegerOverflow {
            column: column.to_owned(),
            operation: OP_SEQUENTIAL_INTEGER,
        })
    }
}

fn fill_integer_array<T, Conv>(
    column: &str,
    array: &dyn Array,
    counter: &SequentialCounter,
    preserve_nulls: bool,
    type_min: i128,
    type_max: i128,
    convert: Conv,
) -> Result<ArrayRef>
where
    T: ArrowPrimitiveType,
    Conv: Fn(i128) -> Option<T::Native>,
{
    let len = array.len();
    let needed = if preserve_nulls {
        len - array.null_count()
    } else {
        len
    };
    let mut current_val = counter.reserve_range(column, needed, type_min, type_max)?;
    let step = i128::from(counter.step);
    let mut builder = PrimitiveBuilder::<T>::with_capacity(len);

    for row in 0..len {
        if preserve_nulls && array.is_null(row) {
            builder.append_null();
        } else {
            let native = convert(current_val).ok_or_else(|| DeidError::IntegerOverflow {
                column: column.to_owned(),
                operation: OP_SEQUENTIAL_INTEGER,
            })?;
            builder.append_value(native);
            current_val += step;
        }
    }

    Ok(Arc::new(builder.finish()))
}

/// Generate monotonically increasing sequential integers for an Arrow integer array using a
/// shared per-column [`SequentialCounter`].
///
/// Supports `Int8`, `Int16`, `Int32`, `Int64`, and `UInt8`.
///
/// # Errors
/// - [`DeidError::UnsupportedType`] if `array` is not a supported integer Arrow type.
/// - [`DeidError::IntegerOverflow`] if any emitted value exceeds the target integer type range.
pub fn sequential_integer_array_with_counter(
    column: &str,
    array: &dyn Array,
    counter: &SequentialCounter,
    preserve_nulls: bool,
) -> Result<ArrayRef> {
    match array.data_type() {
        DataType::Int8 => fill_integer_array::<Int8Type, _>(
            column,
            array,
            counter,
            preserve_nulls,
            i128::from(i8::MIN),
            i128::from(i8::MAX),
            |v| i8::try_from(v).ok(),
        ),
        DataType::Int16 => fill_integer_array::<Int16Type, _>(
            column,
            array,
            counter,
            preserve_nulls,
            i128::from(i16::MIN),
            i128::from(i16::MAX),
            |v| i16::try_from(v).ok(),
        ),
        DataType::Int32 => fill_integer_array::<Int32Type, _>(
            column,
            array,
            counter,
            preserve_nulls,
            i128::from(i32::MIN),
            i128::from(i32::MAX),
            |v| i32::try_from(v).ok(),
        ),
        DataType::Int64 => fill_integer_array::<Int64Type, _>(
            column,
            array,
            counter,
            preserve_nulls,
            i128::from(i64::MIN),
            i128::from(i64::MAX),
            |v| i64::try_from(v).ok(),
        ),
        DataType::UInt8 => fill_integer_array::<UInt8Type, _>(
            column,
            array,
            counter,
            preserve_nulls,
            0,
            i128::from(u8::MAX),
            |v| u8::try_from(v).ok(),
        ),
        other => Err(DeidError::UnsupportedType {
            column: column.to_owned(),
            operation: OP_SEQUENTIAL_INTEGER,
            data_type: format!("{other:?}"),
        }),
    }
}

/// Stateless helper that generates sequential integers starting at `start` with increment `step`
/// for a single Arrow integer array (used by control-plane preview and unit tests).
///
/// # Errors
/// - [`DeidError::Policy`] if `step <= 0`.
/// - [`DeidError::UnsupportedType`] if `array` is not a supported integer Arrow type.
/// - [`DeidError::IntegerOverflow`] if any emitted value exceeds the target integer type range.
pub fn sequential_integer_array(
    column: &str,
    array: &dyn Array,
    start: i64,
    step: i64,
    preserve_nulls: bool,
) -> Result<ArrayRef> {
    let counter = SequentialCounter::new(column, start, step)?;
    sequential_integer_array_with_counter(column, array, &counter, preserve_nulls)
}

#[cfg(test)]
mod tests {
    use arrow_array::{
        Float64Array, Int8Array, Int16Array, Int32Array, Int64Array, StringArray, UInt8Array,
    };

    use super::*;

    #[test]
    fn sequential_integer_increments_across_batches_and_preserves_nulls() {
        let counter = SequentialCounter::new("encounter_id", 1000, 1).expect("counter");
        let b1 = Int64Array::from(vec![Some(5), None, Some(9)]);
        let b2 = Int64Array::from(vec![Some(10), Some(20)]);

        let out1 = sequential_integer_array_with_counter("encounter_id", &b1, &counter, true)
            .expect("batch 1");
        let out2 = sequential_integer_array_with_counter("encounter_id", &b2, &counter, true)
            .expect("batch 2");

        let a1 = out1.as_any().downcast_ref::<Int64Array>().expect("i64");
        let a2 = out2.as_any().downcast_ref::<Int64Array>().expect("i64");
        assert_eq!(
            a1.iter().collect::<Vec<_>>(),
            vec![Some(1000), None, Some(1001)]
        );
        assert_eq!(a2.iter().collect::<Vec<_>>(), vec![Some(1002), Some(1003)]);
    }

    #[test]
    fn sequential_integer_fills_nulls_when_preserve_nulls_false() {
        let arr = Int32Array::from(vec![Some(1), None, None]);
        let out = sequential_integer_array("id", &arr, 10, 5, false).expect("seq");
        let a = out.as_any().downcast_ref::<Int32Array>().expect("i32");
        assert_eq!(
            a.iter().collect::<Vec<_>>(),
            vec![Some(10), Some(15), Some(20)]
        );
    }

    #[test]
    #[expect(clippy::similar_names)]
    fn sequential_integer_supports_all_integer_types() {
        let i8_arr = Int8Array::from(vec![Some(0), Some(0)]);
        let out_i8 = sequential_integer_array("c", &i8_arr, -2, 3, true).expect("i8");
        assert_eq!(
            out_i8
                .as_any()
                .downcast_ref::<Int8Array>()
                .expect("i8")
                .values(),
            &[-2, 1]
        );

        let i16_arr = Int16Array::from(vec![Some(0), Some(0)]);
        let out_i16 = sequential_integer_array("c", &i16_arr, 500, 10, true).expect("i16");
        assert_eq!(
            out_i16
                .as_any()
                .downcast_ref::<Int16Array>()
                .expect("i16")
                .values(),
            &[500, 510]
        );

        let u8_arr = UInt8Array::from(vec![Some(0), Some(0)]);
        let out_u8 = sequential_integer_array("c", &u8_arr, 250, 5, true).expect("u8");
        assert_eq!(
            out_u8
                .as_any()
                .downcast_ref::<UInt8Array>()
                .expect("u8")
                .values(),
            &[250, 255]
        );
    }

    #[test]
    fn sequential_integer_fails_closed_on_overflow_and_non_integer() {
        let counter = SequentialCounter::new("tiny", 126, 2).expect("counter");
        let ok_batch = Int8Array::from(vec![Some(1)]);
        let out = sequential_integer_array_with_counter("tiny", &ok_batch, &counter, true)
            .expect("126 fits");
        assert_eq!(
            out.as_any()
                .downcast_ref::<Int8Array>()
                .expect("i8")
                .value(0),
            126
        );

        // Next value would be 128 > i8::MAX (127): must fail closed.
        let overflow_batch = Int8Array::from(vec![Some(1)]);
        let err = sequential_integer_array_with_counter("tiny", &overflow_batch, &counter, true)
            .expect_err("must overflow");
        assert!(matches!(err, DeidError::IntegerOverflow { .. }));

        // i64::MAX overflow must also fail closed without wrapping.
        let i64_arr = Int64Array::from(vec![Some(1), Some(2)]);
        let err = sequential_integer_array("big", &i64_arr, i64::MAX, 1, true)
            .expect_err("i64::MAX + 1 must overflow");
        assert!(matches!(err, DeidError::IntegerOverflow { .. }));

        // Non-integer types must be rejected.
        let f64_arr = Float64Array::from(vec![Some(1.0)]);
        let err = sequential_integer_array("score", &f64_arr, 0, 1, true)
            .expect_err("float64 must be rejected");
        assert!(matches!(err, DeidError::UnsupportedType { .. }));

        let str_arr = StringArray::from(vec![Some("a")]);
        let err = sequential_integer_array("name", &str_arr, 0, 1, true)
            .expect_err("utf8 must be rejected");
        assert!(matches!(err, DeidError::UnsupportedType { .. }));
    }
}
